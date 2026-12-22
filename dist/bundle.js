// src/main.ts
import * as THREE4 from "three";

// ../opt/pillowfort/web-kit/platform.ts
var HOST_STORAGE_TIMEOUT_MS = 2e3;
var timedOutStorages = /* @__PURE__ */ new WeakSet();
function getPillowfort() {
  return globalThis.pillowfort;
}
function callHostStorage(storage, fn) {
  if (timedOutStorages.has(storage)) {
    return Promise.reject(new Error("Host storage timed out"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer2 = setTimeout(() => {
      if (settled) return;
      settled = true;
      timedOutStorages.add(storage);
      console.warn(
        "[web-kit] host storage timed out; falling back to localStorage for this session."
      );
      reject(new Error("Host storage timed out"));
    }, HOST_STORAGE_TIMEOUT_MS);
    Promise.resolve().then(fn).then(
      (value) => {
        clearTimeout(timer2);
        if (!settled) {
          settled = true;
          resolve(value);
        }
      },
      (err) => {
        clearTimeout(timer2);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    );
  });
}
function readLocalStorage(key, defaultValue) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === void 0) return defaultValue;
    return JSON.parse(raw);
  } catch {
    return defaultValue;
  }
}
function writeLocalStorage(key, value) {
  try {
    if (value === void 0) {
      globalThis.localStorage?.removeItem(key);
      return;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== void 0) {
      globalThis.localStorage?.setItem(key, serialized);
    }
  } catch {
  }
}
async function loadState(key, defaultValue) {
  const storage = getPillowfort()?.storage;
  if (storage?.get) {
    try {
      const value = await callHostStorage(
        storage,
        () => storage.get(key, defaultValue)
      );
      return value === null || value === void 0 ? defaultValue : value;
    } catch {
    }
  }
  return readLocalStorage(key, defaultValue);
}
async function saveState(key, value) {
  const storage = getPillowfort()?.storage;
  if (storage?.set) {
    try {
      return await callHostStorage(storage, () => storage.set(key, value));
    } catch {
    }
  }
  writeLocalStorage(key, value);
  return value;
}

// ../opt/pillowfort/web-kit/audio.ts
function clamp01(v) {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}
async function readSavedMute(key) {
  const val = await loadState(key, null);
  return typeof val === "boolean" ? val : null;
}
function writeSavedMute(key, muted) {
  void saveState(key, muted);
}
function createAudio(options = {}) {
  let bgmVolume = clamp01(options.bgmVolume ?? 0.5);
  let sfxVolume = clamp01(options.sfxVolume ?? 0.8);
  let muted = Boolean(options.muted ?? false);
  const muteStorageKey = options.muteStorageKey;
  const defaultSfxMinGapMs = Math.max(0, options.defaultSfxMinGapMs ?? 40);
  const now = options.now ?? (() => performance.now());
  let ctx = null;
  let masterGain = null;
  let bgmGain = null;
  let sfxGain = null;
  let disposed = false;
  let muteExplicitlySet = false;
  const rawBytes = /* @__PURE__ */ new Map();
  const decoded = /* @__PURE__ */ new Map();
  const pendingLoads = /* @__PURE__ */ new Map();
  const registeredKeys = /* @__PURE__ */ new Set();
  const pendingDecodes = /* @__PURE__ */ new Map();
  const lastSfxAt = /* @__PURE__ */ new Map();
  let currentBgm = null;
  let pendingBgm = null;
  let loadingBgmKey = null;
  let bgmGeneration = 0;
  if (muteStorageKey) {
    void readSavedMute(muteStorageKey).then((saved) => {
      if (!disposed && !muteExplicitlySet && saved !== null) {
        muted = saved;
        syncGains();
      }
    });
  }
  function syncGains() {
    if (masterGain) masterGain.gain.value = muted ? 0 : 1;
    if (bgmGain) bgmGain.gain.value = bgmVolume;
    if (sfxGain) sfxGain.gain.value = sfxVolume;
  }
  function ensureContext() {
    if (disposed) return null;
    if (ctx) return ctx;
    const ctor = options.createContext ?? (() => {
      const AudioCtx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
      if (!AudioCtx) throw new Error("AudioContext unavailable");
      return new AudioCtx();
    });
    try {
      ctx = ctor();
      masterGain = ctx.createGain();
      bgmGain = ctx.createGain();
      sfxGain = ctx.createGain();
      bgmGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(ctx.destination);
      syncGains();
      return ctx;
    } catch {
      ctx = null;
      return null;
    }
  }
  async function fetchBytes(url) {
    try {
      const res = await fetch(String(url));
      if (!res.ok) return null;
      return await res.arrayBuffer();
    } catch {
      return null;
    }
  }
  async function resolveBuffer(keyOrUrl) {
    if (disposed) return null;
    const cached = decoded.get(keyOrUrl);
    if (cached) return cached;
    const inflight = pendingDecodes.get(keyOrUrl);
    if (inflight) return inflight;
    const task = (async () => {
      try {
        const pendingLoad = pendingLoads.get(keyOrUrl);
        if (pendingLoad) {
          await pendingLoad;
          if (disposed) return null;
          const afterLoad = decoded.get(keyOrUrl);
          if (afterLoad) return afterLoad;
        }
        const audioCtx = ensureContext();
        if (!audioCtx) return null;
        let bytes = rawBytes.get(keyOrUrl);
        if (!bytes) {
          if (registeredKeys.has(keyOrUrl)) return null;
          const fetched = await fetchBytes(keyOrUrl);
          if (!fetched || disposed) return null;
          bytes = fetched;
        }
        const buf = await audioCtx.decodeAudioData(bytes.slice(0));
        if (disposed) return null;
        rawBytes.delete(keyOrUrl);
        decoded.set(keyOrUrl, buf);
        return buf;
      } catch {
        rawBytes.delete(keyOrUrl);
        return null;
      } finally {
        pendingDecodes.delete(keyOrUrl);
      }
    })();
    pendingDecodes.set(keyOrUrl, task);
    return task;
  }
  function stopBgm(fadeMs = 0) {
    bgmGeneration++;
    pendingBgm = null;
    loadingBgmKey = null;
    if (!currentBgm) return;
    const active = currentBgm;
    currentBgm = null;
    try {
      if (fadeMs > 0 && ctx && active.gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        active.gain.gain.cancelScheduledValues?.(t);
        active.gain.gain.setValueAtTime?.(active.gain.gain.value, t);
        active.gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1e3);
        active.source.stop(t + fadeMs / 1e3);
      } else {
        active.source.stop();
      }
    } catch {
    }
  }
  function startBgmNow(key, opts, gen) {
    loadingBgmKey = key;
    void resolveBuffer(key).then((buffer) => {
      if (gen === bgmGeneration && loadingBgmKey === key) {
        loadingBgmKey = null;
      }
      if (disposed || gen !== bgmGeneration || !buffer || !ctx || !bgmGain) {
        return;
      }
      if (ctx.state === "suspended") {
        pendingBgm = { key, opts };
        return;
      }
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      const targetVol = clamp01(opts.volume ?? 1);
      source.buffer = buffer;
      source.loop = opts.loop ?? true;
      source.connect(gain);
      gain.connect(bgmGain);
      const fadeMs = Math.max(0, opts.fadeMs ?? 0);
      if (fadeMs > 0 && gain.gain.linearRampToValueAtTime) {
        const t = ctx.currentTime;
        gain.gain.setValueAtTime?.(0, t);
        gain.gain.linearRampToValueAtTime(targetVol, t + fadeMs / 1e3);
      } else {
        gain.gain.value = targetVol;
      }
      source.onended = () => {
        if (currentBgm?.source === source) {
          currentBgm = null;
        }
      };
      source.start();
      currentBgm = { key, source, gain };
    });
  }
  function playBgm(keyOrUrl, opts = {}) {
    if (disposed) return;
    if (currentBgm?.key === keyOrUrl || loadingBgmKey === keyOrUrl) return;
    stopBgm(opts.fadeMs ?? 0);
    const gen = ++bgmGeneration;
    const audioCtx = ensureContext();
    if (!audioCtx || audioCtx.state === "suspended") {
      pendingBgm = { key: keyOrUrl, opts };
      return;
    }
    startBgmNow(keyOrUrl, opts, gen);
  }
  async function unlock() {
    if (disposed) return;
    const audioCtx = ensureContext();
    if (!audioCtx) return;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return;
      }
    }
    if (audioCtx.state === "running") {
      abort.abort();
      if (pendingBgm && !disposed) {
        const { key, opts } = pendingBgm;
        pendingBgm = null;
        startBgmNow(key, opts, bgmGeneration);
      }
    }
  }
  const abort = new AbortController();
  const win = globalThis.window;
  if (win?.addEventListener) {
    const onGesture = () => {
      void unlock();
    };
    win.addEventListener("pointerdown", onGesture, { signal: abort.signal });
    win.addEventListener("keydown", onGesture, { signal: abort.signal });
  }
  return {
    get context() {
      return ctx;
    },
    get bgmGain() {
      return bgmGain;
    },
    get sfxGain() {
      return sfxGain;
    },
    unlock,
    async load(tracks) {
      if (disposed) return { loaded: [], failed: Object.keys(tracks) };
      const loaded = [];
      const failed = [];
      await Promise.all(
        Object.entries(tracks).map(([key, url]) => {
          registeredKeys.add(key);
          const task = (async () => {
            const bytes = await fetchBytes(url);
            if (!bytes || disposed) {
              failed.push(key);
              return;
            }
            if (ctx) {
              try {
                const buf = await ctx.decodeAudioData(bytes.slice(0));
                if (disposed) {
                  failed.push(key);
                  return;
                }
                decoded.set(key, buf);
                loaded.push(key);
                return;
              } catch {
                failed.push(key);
                return;
              }
            }
            rawBytes.set(key, bytes);
            loaded.push(key);
          })();
          const tracked = task.finally(() => {
            if (pendingLoads.get(key) === tracked) {
              pendingLoads.delete(key);
            }
          });
          pendingLoads.set(key, tracked);
          return tracked;
        })
      );
      return { loaded, failed };
    },
    playBgm,
    stopBgm,
    playSfx(keyOrUrl, opts = {}) {
      if (disposed || muted) return;
      const audioCtx = ensureContext();
      if (!audioCtx || audioCtx.state === "suspended" || !sfxGain) return;
      const minGap = opts.minGapMs ?? defaultSfxMinGapMs;
      const t = now();
      const prev = lastSfxAt.get(keyOrUrl);
      if (minGap > 0 && prev !== void 0 && t - prev < minGap) return;
      lastSfxAt.set(keyOrUrl, t);
      void resolveBuffer(keyOrUrl).then((buffer) => {
        if (disposed || muted || !buffer || !ctx || !sfxGain) return;
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        source.buffer = buffer;
        const baseRate = opts.rate ?? 1;
        const jitter = opts.jitter ?? 0;
        if (source.playbackRate) {
          source.playbackRate.value = jitter > 0 ? Math.max(0.25, baseRate + (Math.random() * 2 - 1) * jitter) : baseRate;
        }
        gain.gain.value = clamp01(opts.volume ?? 1);
        source.connect(gain);
        gain.connect(sfxGain);
        source.start();
      });
    },
    setMuted(next) {
      muteExplicitlySet = true;
      muted = Boolean(next);
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
    },
    toggleMute() {
      muteExplicitlySet = true;
      muted = !muted;
      syncGains();
      if (muteStorageKey) writeSavedMute(muteStorageKey, muted);
      return muted;
    },
    isMuted: () => muted,
    setBgmVolume(volume) {
      bgmVolume = clamp01(volume);
      syncGains();
    },
    setSfxVolume(volume) {
      sfxVolume = clamp01(volume);
      syncGains();
    },
    dispose() {
      disposed = true;
      stopBgm();
      abort.abort();
      const toClose = ctx;
      ctx = null;
      masterGain = null;
      bgmGain = null;
      sfxGain = null;
      void toClose?.close?.().catch(() => {
      });
    }
  };
}

// src/hud.ts
import * as THREE from "three";

// src/constants.ts
var WORLD_HALF_SIZE = 340;
var MATCH_DURATION_SEC = 480;
var ISLANDS_TO_WIN = 15;
var STARTING_GOLD = 60;
var MAX_AI_CAPTAINS = 10;
var MAX_STORMS = 6;
var PLAYER_START_X = [-240, 240];
var PLAYER_START_Z = [-8, -8];
var TEAM_COLORS = {
  [-1]: 14858076,
  // Neutral gold
  0: 15223869,
  // P1 Crimson
  1: 3447003
  // P2 Sapphire
};
var TEAM_HEX = {
  [-1]: "#e2b75c",
  0: "#e84c3d",
  1: "#3498db"
};
var AI_PALETTE = [
  { hex: 3066993, css: "#2ecc71" },
  // Emerald
  { hex: 10181046, css: "#9b59b6" },
  // Amethyst
  { hex: 15965202, css: "#f39c12" },
  // Tangerine
  { hex: 1752220, css: "#1abc9c" },
  // Teal
  { hex: 15221651, css: "#e84393" },
  // Magenta
  { hex: 10734392, css: "#a3cb38" },
  // Lime
  { hex: 16742777, css: "#ff7979" },
  // Coral
  { hex: 7101671, css: "#6c5ce7" },
  // Indigo
  { hex: 15105570, css: "#e67e22" },
  // Copper
  { hex: 53971, css: "#00d2d3" }
  // Cyan
];
function getOwnerColorHex(owner) {
  if (owner in TEAM_COLORS) return TEAM_COLORS[owner];
  const aiIdx = owner - 2;
  if (aiIdx >= 0 && aiIdx < AI_PALETTE.length) return AI_PALETTE[aiIdx].hex;
  return TEAM_COLORS[-1];
}
function getOwnerColorCss(owner) {
  if (owner in TEAM_HEX) return TEAM_HEX[owner];
  const aiIdx = owner - 2;
  if (aiIdx >= 0 && aiIdx < AI_PALETTE.length) return AI_PALETTE[aiIdx].css;
  return TEAM_HEX[-1];
}
var AI_CAPTAIN_NAMES = [
  "Capt. Blacktide",
  "Capt. Aurelia",
  "Capt. Ironwake",
  "Capt. Corvus",
  "Capt. Redfin",
  "Capt. Vesper",
  "Capt. Brineclaw",
  "Capt. Kestrel",
  "Capt. Solis",
  "Capt. Galeborn",
  "Capt. Rook",
  "Capt. Driftwood",
  "Capt. Flintlock",
  "Capt. Maris",
  "Capt. Stormhelm",
  "Capt. Oakhart",
  "Capt. Skerry",
  "Capt. Halcyon",
  "Capt. Reefwalker",
  "Capt. Sable"
];
var AI_SPAWN_POINTS = [
  { x: -135, z: -225 },
  { x: 135, z: 225 },
  { x: 135, z: -225 },
  { x: -135, z: 225 },
  { x: 0, z: -72 },
  { x: 0, z: 72 },
  { x: -255, z: -155 },
  { x: 255, z: 155 },
  { x: 255, z: -155 },
  { x: -255, z: 155 }
];
var DIFFICULTY_SETTINGS = {
  easy: {
    label: "Easy",
    stormCount: 3,
    monsterCount: 8,
    energyDrainMult: 0.8,
    satDrainMult: 0.8,
    brawlThreshold: 20,
    stormStrengthMult: 0.85,
    tierWeights: [0.6, 0.3, 0.1]
  },
  moderate: {
    label: "Moderate",
    stormCount: 4,
    monsterCount: 11,
    energyDrainMult: 1,
    satDrainMult: 1,
    brawlThreshold: 25,
    stormStrengthMult: 1,
    tierWeights: [0.25, 0.5, 0.25]
  },
  competitive: {
    label: "Competitive",
    stormCount: 6,
    monsterCount: 15,
    energyDrainMult: 1.35,
    satDrainMult: 1.38,
    brawlThreshold: 32,
    stormStrengthMult: 1.25,
    tierWeights: [0.1, 0.25, 0.65]
  }
};
var ISLAND_DEFS = [
  // Central contested archipelago (5)
  { id: 0, name: "Crown Citadel", x: 0, z: 0, radius: 17.5, dockAngle: 0.4, initialGarrison: 5, biome: "volcanic", foodRate: 1.2, drinkRate: 1.1, supplyRate: 1.5 },
  { id: 1, name: "Northwatch Bastion", x: 0, z: -122, radius: 15, dockAngle: Math.PI * 0.5, initialGarrison: 4, biome: "emerald", foodRate: 1.1, drinkRate: 1.2, supplyRate: 1.1 },
  { id: 2, name: "Southwind Harbor", x: 0, z: 122, radius: 15, dockAngle: -Math.PI * 0.5, initialGarrison: 3, biome: "coral", foodRate: 1.3, drinkRate: 1, supplyRate: 1 },
  { id: 3, name: "Sunken Spire", x: -8, z: -252, radius: 13.5, dockAngle: 1.5, initialGarrison: 3, biome: "volcanic", foodRate: 0.9, drinkRate: 1, supplyRate: 1.5 },
  { id: 4, name: "Frostpeak Reach", x: 8, z: 252, radius: 14, dockAngle: -1.5, initialGarrison: 3, biome: "misty", foodRate: 1, drinkRate: 1.3, supplyRate: 1.3 },
  // West sector — Player 1 side (12)
  { id: 5, name: "Whispering Reef", x: -85, z: -55, radius: 13, dockAngle: 0.25, initialGarrison: 2, biome: "coral", foodRate: 1, drinkRate: 1.3, supplyRate: 1.1 },
  { id: 6, name: "Driftwood Cay", x: -88, z: 62, radius: 13, dockAngle: -0.3, initialGarrison: 2, biome: "tropical", foodRate: 1.3, drinkRate: 1.1, supplyRate: 1 },
  { id: 7, name: "Amber Cove", x: -105, z: -175, radius: 13.5, dockAngle: 1.05, initialGarrison: 0, biome: "golden", foodRate: 1, drinkRate: 1.4, supplyRate: 1 },
  { id: 8, name: "Emerald Shoal", x: -105, z: 175, radius: 13.5, dockAngle: -1.05, initialGarrison: 0, biome: "emerald", foodRate: 1.2, drinkRate: 1.3, supplyRate: 1 },
  { id: 9, name: "Pearl Cay", x: -180, z: -68, radius: 14, dockAngle: 2.35, initialGarrison: 0, biome: "tropical", foodRate: 1.3, drinkRate: 1, supplyRate: 0.9 },
  { id: 10, name: "Palm Haven", x: -182, z: 68, radius: 14, dockAngle: -2.35, initialGarrison: 0, biome: "tropical", foodRate: 1.4, drinkRate: 1.1, supplyRate: 0.9 },
  { id: 11, name: "Stormcrag", x: -205, z: -185, radius: 15, dockAngle: 0.75, initialGarrison: 2, biome: "volcanic", foodRate: 0.9, drinkRate: 1, supplyRate: 1.5 },
  { id: 12, name: "Mistwood Fjord", x: -205, z: 185, radius: 14.5, dockAngle: -0.75, initialGarrison: 2, biome: "misty", foodRate: 1.1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 13, name: "Northveil Isle", x: -145, z: -285, radius: 13, dockAngle: 1.3, initialGarrison: 0, biome: "misty", foodRate: 1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 14, name: "Sunlit Atoll", x: -145, z: 285, radius: 13, dockAngle: -1.3, initialGarrison: 0, biome: "golden", foodRate: 1.3, drinkRate: 1.2, supplyRate: 1 },
  { id: 15, name: "Ironbay Cliff", x: -292, z: -125, radius: 13.5, dockAngle: 0.45, initialGarrison: 0, biome: "volcanic", foodRate: 0.9, drinkRate: 1, supplyRate: 1.4 },
  { id: 16, name: "Coral Sanctuary", x: -292, z: 125, radius: 13.5, dockAngle: -0.45, initialGarrison: 0, biome: "coral", foodRate: 1.2, drinkRate: 1.2, supplyRate: 1.1 },
  // East sector — Player 2 side (12)
  { id: 17, name: "Sapphire Outpost", x: 85, z: 55, radius: 13, dockAngle: Math.PI + 0.25, initialGarrison: 2, biome: "emerald", foodRate: 1, drinkRate: 1.3, supplyRate: 1.1 },
  { id: 18, name: "Azure Shoal", x: 88, z: -62, radius: 13, dockAngle: Math.PI - 0.3, initialGarrison: 2, biome: "coral", foodRate: 1.3, drinkRate: 1.1, supplyRate: 1 },
  { id: 19, name: "Sunfire Isle", x: 105, z: -175, radius: 13.5, dockAngle: Math.PI - 1.05, initialGarrison: 0, biome: "tropical", foodRate: 1, drinkRate: 1.4, supplyRate: 1 },
  { id: 20, name: "Jade Lagoon", x: 105, z: 175, radius: 13.5, dockAngle: -Math.PI + 1.05, initialGarrison: 0, biome: "emerald", foodRate: 1.2, drinkRate: 1.3, supplyRate: 1 },
  { id: 21, name: "Golden Bay", x: 180, z: -68, radius: 14, dockAngle: 0.78, initialGarrison: 0, biome: "golden", foodRate: 1.3, drinkRate: 1, supplyRate: 0.9 },
  { id: 22, name: "Coconut Reach", x: 182, z: 68, radius: 14, dockAngle: -0.78, initialGarrison: 0, biome: "tropical", foodRate: 1.4, drinkRate: 1.1, supplyRate: 0.9 },
  { id: 23, name: "Ironcliff Keep", x: 205, z: -185, radius: 15, dockAngle: Math.PI - 0.75, initialGarrison: 2, biome: "volcanic", foodRate: 0.9, drinkRate: 1, supplyRate: 1.5 },
  { id: 24, name: "Frosthaven Cove", x: 205, z: 185, radius: 14.5, dockAngle: -Math.PI + 0.75, initialGarrison: 2, biome: "misty", foodRate: 1.1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 25, name: "Glacierspire", x: 145, z: -285, radius: 13, dockAngle: Math.PI - 1.3, initialGarrison: 0, biome: "misty", foodRate: 1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 26, name: "Marigold Key", x: 145, z: 285, radius: 13, dockAngle: -Math.PI + 1.3, initialGarrison: 0, biome: "golden", foodRate: 1.3, drinkRate: 1.2, supplyRate: 1 },
  { id: 27, name: "Crimson Crag", x: 292, z: -125, radius: 13.5, dockAngle: Math.PI - 0.45, initialGarrison: 0, biome: "volcanic", foodRate: 0.9, drinkRate: 1, supplyRate: 1.4 },
  { id: 28, name: "Starfish Reef", x: 292, z: 125, radius: 13.5, dockAngle: -Math.PI + 0.45, initialGarrison: 0, biome: "coral", foodRate: 1.2, drinkRate: 1.2, supplyRate: 1.1 }
];
var MONSTER_HOMES = [
  { x: -52, z: -130 },
  { x: 52, z: -130 },
  { x: -52, z: 130 },
  { x: 52, z: 130 },
  { x: -145, z: -120 },
  { x: 145, z: -120 },
  { x: -145, z: 120 },
  { x: 145, z: 120 },
  { x: -260, z: -210 },
  { x: 260, z: 210 },
  { x: 0, z: 195 },
  // Extra Competitive-tier sea monsters (indices 11..14)
  { x: 0, z: -195 },
  { x: -260, z: 210 },
  { x: 260, z: -210 },
  { x: -55, z: 0 }
];
var MERCHANT_DEFS = [
  { id: 0, name: "SS Golden Gull", offerType: "provisions", route: [9, 5, 1, 7, 11, 15, 10], speed: 8, crew: 7 },
  { id: 1, name: "MS Tradewind", offerType: "provisions", route: [21, 18, 1, 19, 23, 27, 22], speed: 8, crew: 8 },
  { id: 2, name: "SS Saffron Star", offerType: "shipwright", route: [16, 10, 6, 0, 17, 22, 28, 21, 18, 5, 9, 15], speed: 8.6, crew: 10 },
  { id: 3, name: "MS Ivory Compass", offerType: "rum_cargo", route: [13, 3, 25, 19, 1, 7], speed: 8.3, crew: 6 },
  { id: 4, name: "SS Amber Tide", offerType: "gold_buyer", route: [14, 4, 26, 20, 2, 8], speed: 8.3, crew: 9 }
];
var STORM_DEFS = [
  {
    id: 0,
    name: "Tempest Eye",
    orbitCenterX: -125,
    orbitCenterZ: -40,
    orbitRadiusX: 70,
    orbitRadiusZ: 95,
    orbitPhase: 0.4,
    orbitSpeed: 0.085,
    radius: 44,
    windAngle: 0.55,
    windStrength: 9.5
  },
  {
    id: 1,
    name: "Gale Maelstrom",
    orbitCenterX: 125,
    orbitCenterZ: 35,
    orbitRadiusX: 72,
    orbitRadiusZ: 92,
    orbitPhase: 2.3,
    orbitSpeed: 0.08,
    radius: 44,
    windAngle: -2.4,
    windStrength: 9.5
  },
  {
    id: 2,
    name: "Squall Front",
    orbitCenterX: 0,
    orbitCenterZ: -175,
    orbitRadiusX: 120,
    orbitRadiusZ: 55,
    orbitPhase: 4.1,
    orbitSpeed: 0.072,
    radius: 46,
    windAngle: 0.15,
    windStrength: 10.2
  },
  {
    id: 3,
    name: "Abyssal Cyclone",
    orbitCenterX: 0,
    orbitCenterZ: 175,
    orbitRadiusX: 118,
    orbitRadiusZ: 55,
    orbitPhase: 1.2,
    orbitSpeed: 0.075,
    radius: 46,
    windAngle: -2.95,
    windStrength: 10.2
  },
  // Extra Competitive-tier dynamic storm zones (indices 4..5)
  {
    id: 4,
    name: "Vortex Squall",
    orbitCenterX: -225,
    orbitCenterZ: 0,
    orbitRadiusX: 55,
    orbitRadiusZ: 145,
    orbitPhase: 0.9,
    orbitSpeed: 0.09,
    radius: 42,
    windAngle: 1.4,
    windStrength: 10.8
  },
  {
    id: 5,
    name: "Dread Typhoon",
    orbitCenterX: 225,
    orbitCenterZ: 0,
    orbitRadiusX: 55,
    orbitRadiusZ: 145,
    orbitPhase: 3.7,
    orbitSpeed: 0.09,
    radius: 42,
    windAngle: -1.65,
    windStrength: 10.8
  }
];
var SHIP_BASE_SPEED = 13.5;
var SHIP_TURN_SPEED = 1.85;
var STORM_TAILWIND_BONUS = 0.28;
var STORM_HEADWIND_PENALTY = 0.18;
var STORM_BOOST_HULL_STRAIN = 5;
var STORM_HULL_DPS = 2.6;
var STORM_MOOD_DPS = 2.8;
var DOCK_INTERACT_RADIUS = 13.5;
var CANNON_RANGE = 38;
var BOARDING_RANGE = 13.5;
var LOCK_ON_RANGE = 56;
var LOCK_ON_BREAK_RANGE = 76;
var MAX_ESCORT_SHIPS = 1;
var ESCORT_CREW_THRESHOLD = 25;
var SINK_ANIM_DURATION = 1.8;
var ESCORT_CANNON_COOLDOWN = 3.2;
var TRADE_RANGE = 22;
var MERCHANT_TRADE_RANGE = 20;
var MONSTER_AGGRO_RANGE = 24;
var MONSTER_HIT_RANGE = 8.5;
var PLAYER_CANNON_COOLDOWN = 1.5;
var PLAYER_WARNING_CANNON_COOLDOWN = 1.5;
var SHIP_BOARDING_COOLDOWN = 4.5;
var ISLAND_RAID_TICK_SEC = 1.1;
var STARTING_FOOD = 12;
var STARTING_DRINKS = 10;
var FEED_FOOD_COST = 10;
var FEED_ENERGY_GAIN = 26;
var DRINK_COST = 8;
var DRINK_SAT_GAIN = 28;
var UPGRADE_BASE_COST = 25;
var REPAIR_CREW_ASSIGNED = 3;
var REPAIR_HP_PER_SEC = 9;
var COLONIZE_MIN_GARRISON = 3;
var TREASURE_DISCOVERY_RADIUS = 52;
var TREASURE_INTERACT_RADIUS = 14.5;
var TREASURE_REWARD_GOLD = 250;
var TREASURE_REWARD_FOOD = 10;
var TREASURE_REWARD_DRINKS = 8;
var TREASURE_REWARD_SUPPLIES = 25;
var TREASURE_ISLAND_NAMES = [
  "Mistveil Atoll",
  "Sunken Vault Cay",
  "Gilded Mirage",
  "Relic Shoals",
  "Phantom Reef",
  "Sovereign Hoard"
];
var TREASURE_QUADRANT_ANCHORS = [
  // NW far corner
  [
    { x: -298, z: -268 },
    { x: -255, z: -295 }
  ],
  // North mid-outer
  [
    { x: -72, z: -305 },
    { x: 72, z: -305 }
  ],
  // NE far corner
  [
    { x: 298, z: -268 },
    { x: 255, z: -295 }
  ],
  // SW far corner
  [
    { x: -298, z: 268 },
    { x: -255, z: 295 }
  ],
  // South mid-outer
  [
    { x: -72, z: 305 },
    { x: 72, z: 305 }
  ],
  // SE far corner
  [
    { x: 298, z: 268 },
    { x: 255, z: 295 }
  ]
];
var ARTIFACTS = {
  swift_wind: {
    id: "swift_wind",
    name: "Compass of the Swift Wind",
    shortName: "Swift Wind",
    description: "+20% base ship speed & 50% less boost hull damage",
    color: "#5ce1e6"
  },
  kraken_cannon: {
    id: "kraken_cannon",
    name: "Golden Kraken Cannon",
    shortName: "Kraken Cannon",
    description: "+35% broadside cannon damage",
    color: "#ff9f43"
  },
  bottomless_rum: {
    id: "bottomless_rum",
    name: "Bottomless Rum Cask",
    shortName: "Rum Cask",
    description: "Crew mood decays 50% slower",
    color: "#c56cf0"
  },
  siren_hull: {
    id: "siren_hull",
    name: "Siren's Hull Plating",
    shortName: "Siren Hull",
    description: "+40 max ship health & 50% faster hull repairs",
    color: "#2ecc71"
  }
};
var ARTIFACT_IDS = [
  "swift_wind",
  "kraken_cannon",
  "bottomless_rum",
  "siren_hull"
];

// src/hud.ts
var DIFF_DESCRIPTIONS = {
  easy: "Mostly weaker AI crews \u2022 3 storms \u2022 8 sea monsters \u2022 Forgiving crew mood.",
  moderate: "Balanced AI fleet \u2022 4 dynamic storms \u2022 11 sea monsters.",
  competitive: "Mostly strong AI crews \u2022 6 fierce storms \u2022 15 monsters \u2022 Harsh mood drain."
};
var ARTIFACT_ICONS = {
  swift_wind: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8" fill="currentColor"/></svg>',
  kraken_cannon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="13" r="6" fill="currentColor" fill-opacity="0.25"/><path d="M16 8l4-4M18 4h3v3M7 17l-3 3"/></svg>',
  bottomless_rum: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="6" ry="2.5"/><path d="M6 5v14c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5"/><path d="M6 12c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5"/></svg>',
  siren_hull: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3.5v5.5c0 4.8-3.4 8.2-8 9.5-4.6-1.3-8-4.7-8-9.5V6.5L12 3z" fill="currentColor" fill-opacity="0.25"/></svg>'
};
var GameHud = class {
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.minimapCtx = this.minimapCanvas.getContext("2d");
    document.querySelectorAll("#mode-group .mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = Number(btn.dataset.mode) === 1 ? 1 : 2;
        this.applyPlayerModeUI(mode);
      });
    });
    this.inputAiCount.addEventListener("input", () => {
      const n = Number(this.inputAiCount.value) || 4;
      this.aiCountVal.textContent = `${n} ${n === 1 ? "Rival" : "Rivals"}`;
    });
    document.querySelectorAll("#diff-group .diff-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const d = btn.dataset.diff;
        if (!d || !(d in DIFFICULTY_SETTINGS)) return;
        this.selectedDifficulty = d;
        document.querySelectorAll("#diff-group .diff-btn").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        this.diffDesc.textContent = DIFF_DESCRIPTIONS[d];
      });
    });
    this.btnStart.addEventListener("click", () => {
      if (this.btnStart.disabled) return;
      const aiCount = Math.max(1, Math.min(MAX_AI_CAPTAINS, Number(this.inputAiCount.value) || 4));
      this.callbacks.onStart(
        this.inputP1.value,
        this.inputP2.value,
        aiCount,
        this.selectedDifficulty,
        this.selectedPlayerCount
      );
    });
    document.getElementById("btn-restart").addEventListener("click", () => {
      this.callbacks.onRestart();
    });
    document.getElementById("btn-menu")?.addEventListener("click", () => {
      this.callbacks.onReturnToTitle();
    });
    this.btnMute.addEventListener("click", () => {
      const muted = this.callbacks.onToggleMute();
      this.btnMute.textContent = muted ? "Sound: Off" : "Sound: On";
    });
    document.getElementById("btn-help").addEventListener("click", () => this.toggleHelp());
    document.getElementById("btn-close-help").addEventListener("click", () => this.toggleHelp(false));
    document.querySelectorAll("[data-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = Number(btn.dataset.p);
        const act = btn.dataset.act;
        this.callbacks.onAction(pid, act);
      });
    });
    const container0 = document.getElementById("world-labels-p1");
    const container1 = document.getElementById("world-labels-p2");
    this.badgePools = [this.createBadgePool(container0), this.createBadgePool(container1)];
  }
  callbacks;
  titleOverlay = document.getElementById("title-overlay");
  hudOverlay = document.getElementById("hud-overlay");
  helpModal = document.getElementById("help-modal");
  gameoverOverlay = document.getElementById("gameover-overlay");
  btnStart = document.getElementById("btn-start");
  btnMute = document.getElementById("btn-mute");
  inputP1 = document.getElementById("input-p1");
  inputP2 = document.getElementById("input-p2");
  inputAiCount = document.getElementById("input-ai-count");
  aiCountVal = document.getElementById("ai-count-val");
  diffDesc = document.getElementById("diff-desc");
  titleCrest = document.getElementById("title-crest");
  captainGrid = document.getElementById("captain-grid");
  p1SetupLabel = document.getElementById("p1-setup-label");
  helpP1Title = document.getElementById("help-p1-title");
  minimapCanvas = document.getElementById("minimap-canvas");
  minimapCtx;
  selectedDifficulty = "moderate";
  selectedPlayerCount = 2;
  lastScreen = "";
  lastArtifactKeys = ["", ""];
  // Pooled world-space crew badges for each viewport (Left/Full=P1, Right=P2)
  badgePools;
  projVec = new THREE.Vector3();
  applyPlayerModeUI(mode) {
    this.selectedPlayerCount = mode;
    const isSingle = mode === 1;
    document.querySelectorAll("#mode-group .mode-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.mode) === mode);
    });
    this.captainGrid.classList.toggle("single-player", isSingle);
    this.titleCrest.textContent = isSingle ? "Maritime Empire \u2022 1 Player" : "Maritime Empire \u2022 2 Players";
    this.p1SetupLabel.textContent = isSingle ? "Player 1" : "Player 1 (Left Screen)";
  }
  createBadge(parent, extraClass = "", withReload = false) {
    const el = document.createElement("div");
    el.className = extraClass ? `crew-badge ${extraClass}` : "crew-badge";
    const topRow = document.createElement("div");
    topRow.className = "cb-row";
    const dot = document.createElement("span");
    dot.className = "cb-dot";
    const text = document.createElement("span");
    topRow.appendChild(dot);
    topRow.appendChild(text);
    el.appendChild(topRow);
    let reloadWrap;
    let reloadFill;
    let reloadText;
    if (withReload) {
      reloadWrap = document.createElement("div");
      reloadWrap.className = "badge-reload";
      const track = document.createElement("div");
      track.className = "badge-reload-track";
      reloadFill = document.createElement("div");
      reloadFill.className = "badge-reload-fill";
      track.appendChild(reloadFill);
      reloadText = document.createElement("span");
      reloadText.className = "badge-reload-text";
      reloadWrap.appendChild(track);
      reloadWrap.appendChild(reloadText);
      el.appendChild(reloadWrap);
    }
    parent.appendChild(el);
    return {
      el,
      dot,
      text,
      reloadWrap,
      reloadFill,
      reloadText,
      lastText: "",
      lastColor: "",
      lastRaiding: false,
      lastLocked: false,
      visible: false
    };
  }
  createBadgePool(parent) {
    const players = [];
    for (let i = 0; i < 2; i++) players.push(this.createBadge(parent, "player-ship", true));
    const escorts = [];
    for (let i = 0; i < MAX_ESCORT_SHIPS * (2 + MAX_AI_CAPTAINS); i++) escorts.push(this.createBadge(parent));
    const ais = [];
    for (let i = 0; i < MAX_AI_CAPTAINS; i++) ais.push(this.createBadge(parent));
    const merchants = [];
    for (let i = 0; i < MERCHANT_DEFS.length; i++) merchants.push(this.createBadge(parent, "merchant"));
    const islands = [];
    for (let i = 0; i < ISLAND_DEFS.length; i++) islands.push(this.createBadge(parent));
    return { players, escorts, ais, merchants, islands };
  }
  hideBadge(b) {
    if (b.visible) {
      b.visible = false;
      b.el.style.display = "none";
    }
  }
  placeBadge(b, wx, wy, wz, cam, viewW, viewH, label, colorCss, raiding = false, reloadRemaining = 0, reloadMax = 1, locked = false) {
    const dist = Math.hypot(wx - cam.position.x, wz - cam.position.z);
    if (dist > 142) {
      this.hideBadge(b);
      return;
    }
    this.projVec.set(wx, wy, wz).project(cam);
    if (this.projVec.z < -1 || this.projVec.z > 1) {
      this.hideBadge(b);
      return;
    }
    const sx = (this.projVec.x * 0.5 + 0.5) * viewW;
    const sy = (-this.projVec.y * 0.5 + 0.5) * viewH;
    if (sx < 14 || sx > viewW - 14 || sy < 52 || sy > viewH - 42) {
      this.hideBadge(b);
      return;
    }
    if (!b.visible) {
      b.visible = true;
      b.el.style.display = "inline-flex";
    }
    if (b.lastText !== label) {
      b.lastText = label;
      b.text.textContent = label;
    }
    if (b.lastColor !== colorCss) {
      b.lastColor = colorCss;
      b.el.style.borderColor = colorCss;
      b.dot.style.backgroundColor = colorCss;
    }
    if (b.lastRaiding !== raiding) {
      b.lastRaiding = raiding;
      b.el.classList.toggle("raiding", raiding);
    }
    if (b.lastLocked !== locked) {
      b.lastLocked = locked;
      b.el.classList.toggle("locked", locked);
    }
    if (b.reloadWrap && b.reloadFill && b.reloadText) {
      if (reloadRemaining > 0.02 && reloadMax > 0) {
        const pct = Math.max(0, Math.min(100, (1 - reloadRemaining / reloadMax) * 100));
        b.reloadWrap.style.display = "flex";
        b.reloadFill.style.width = `${pct.toFixed(1)}%`;
        b.reloadText.textContent = `Cannon ${reloadRemaining.toFixed(1)}s`;
      } else {
        b.reloadWrap.style.display = "none";
      }
    }
    b.el.style.transform = `translate3d(${Math.round(sx)}px, ${Math.round(sy)}px, 0) translate(-50%, -100%)`;
  }
  updateWorldBadges(sim2, cameras, width2, height2) {
    const hidePool = (v) => {
      const pool = this.badgePools[v];
      for (const b of pool.players) this.hideBadge(b);
      for (const b of pool.escorts) this.hideBadge(b);
      for (const b of pool.ais) this.hideBadge(b);
      for (const b of pool.merchants) this.hideBadge(b);
      for (const b of pool.islands) this.hideBadge(b);
    };
    if (sim2.screen !== "playing") {
      hidePool(0);
      hidePool(1);
      return;
    }
    const isSingle = sim2.playerCount === 1;
    if (isSingle) {
      hidePool(1);
    }
    const halfW = Math.floor(width2 * 0.5);
    const rightW = width2 - halfW;
    const viewWidths = isSingle ? [width2, 0] : [halfW, rightW];
    const viewCount = isSingle ? 1 : 2;
    for (let v = 0; v < viewCount; v++) {
      const cam = cameras[v];
      const vw = viewWidths[v];
      const pool = this.badgePools[v];
      const viewerLockedOwner = sim2.players[v].lockedTargetOwnerId;
      cam.aspect = vw / Math.max(1, height2);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      for (let i = 0; i < 2; i++) {
        if (i >= sim2.playerCount) {
          this.hideBadge(pool.players[i]);
          continue;
        }
        const p = sim2.players[i];
        if (p.sinking) {
          this.hideBadge(pool.players[i]);
          continue;
        }
        const active = sim2.getActiveCrew(p);
        const crewStr = active < p.crew ? `${active}/${p.crew}` : `${p.crew}`;
        const isLocked = i !== v && viewerLockedOwner === p.id;
        const label = i === v ? `Crew ${crewStr}` : isLocked ? `LOCKED \u2022 ${p.name} \u2022 ${crewStr}` : `${p.name} \u2022 ${crewStr}`;
        this.placeBadge(
          pool.players[i],
          p.x,
          6.8 + p.waveHeave,
          p.z,
          cam,
          vw,
          height2,
          label,
          TEAM_HEX[i],
          p.activeRaidIslandId !== null,
          i === v ? p.cannonCooldown : 0,
          p.cannonCooldownMax,
          isLocked
        );
      }
      const activeEscorts = sim2.escorts.filter((e) => e.hp > 0);
      for (let i = 0; i < pool.escorts.length; i++) {
        const esc = activeEscorts[i];
        const badge = pool.escorts[i];
        if (!esc) {
          this.hideBadge(badge);
          continue;
        }
        this.placeBadge(
          badge,
          esc.x,
          5.8 + esc.waveHeave,
          esc.z,
          cam,
          vw,
          height2,
          `${esc.name}`,
          getOwnerColorCss(esc.ownerId),
          false
        );
      }
      for (let i = 0; i < pool.ais.length; i++) {
        const ai = sim2.aiCaptains[i];
        const badge = pool.ais[i];
        if (!ai || ai.respawnTimer > 0) {
          this.hideBadge(badge);
          continue;
        }
        const isLocked = viewerLockedOwner === ai.ownerId;
        const label = isLocked ? `LOCKED \u2022 ${ai.name} \u2022 HP ${Math.round(ai.hp)} \u2022 Crew ${ai.crew}` : `${ai.name} \u2022 Crew ${ai.crew}`;
        this.placeBadge(
          badge,
          ai.x,
          6.5 + ai.waveHeave,
          ai.z,
          cam,
          vw,
          height2,
          label,
          ai.colorCss,
          ai.activeRaidIslandId !== null,
          0,
          1,
          isLocked
        );
      }
      for (let i = 0; i < sim2.merchants.length; i++) {
        const ms = sim2.merchants[i];
        const badge = pool.merchants[i];
        if (!badge) continue;
        this.placeBadge(
          badge,
          ms.x,
          6.2 + ms.waveHeave,
          ms.z,
          cam,
          vw,
          height2,
          `Merchant \u2022 Crew ${ms.crew}`,
          "#2ecc71",
          false
        );
      }
      for (let i = 0; i < sim2.islands.length; i++) {
        const isl = sim2.islands[i];
        const badge = pool.islands[i];
        if (!badge) continue;
        const color = getOwnerColorCss(isl.owner);
        const label = isl.owner === -1 && isl.garrison === 0 ? "Free \u2022 Crew 0" : `Crew ${isl.garrison}`;
        this.placeBadge(
          badge,
          isl.x,
          7.6,
          isl.z,
          cam,
          vw,
          height2,
          label,
          color,
          isl.underRaidBy !== null
        );
      }
    }
  }
  setReady() {
    this.btnStart.disabled = false;
    this.btnStart.dataset.gate = "ready";
    this.btnStart.textContent = "Start Game";
  }
  toggleHelp(force) {
    const show = force !== void 0 ? force : !this.helpModal.classList.contains("visible");
    this.helpModal.classList.toggle("visible", show);
  }
  isHelpOpen() {
    return this.helpModal.classList.contains("visible");
  }
  spawnFloatingText(playerId, text) {
    const stack = document.getElementById(playerId === 0 ? "p1-float-stack" : "p2-float-stack");
    if (!stack) return;
    const el = document.createElement("div");
    el.className = "float-pop";
    el.textContent = text;
    stack.appendChild(el);
    window.setTimeout(() => {
      el.remove();
    }, 2700);
  }
  update(sim2) {
    const isSingle = sim2.playerCount === 1;
    this.hudOverlay.classList.toggle("single-player", isSingle);
    this.helpModal.classList.toggle("single-player", isSingle);
    this.helpP1Title.textContent = isSingle ? "Player 1 Controls" : "Player 1 (Left)";
    if (sim2.screen !== this.lastScreen) {
      this.lastScreen = sim2.screen;
      this.titleOverlay.classList.toggle("hidden", sim2.screen !== "title");
      this.hudOverlay.classList.toggle("active", sim2.screen === "playing");
      this.gameoverOverlay.classList.toggle("visible", sim2.screen === "gameover");
      if (sim2.screen === "gameover") {
        this.renderGameOver(sim2);
      }
    }
    if (sim2.screen !== "playing") return;
    const mins = Math.floor(sim2.timeRemaining / 60);
    const secs = Math.floor(sim2.timeRemaining % 60);
    document.getElementById("top-timer").textContent = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    const c0 = sim2.getOwnedIslandCount(0);
    document.getElementById("top-p1-islands").textContent = `${c0} ${c0 === 1 ? "Island" : "Islands"}`;
    if (!isSingle) {
      const c1 = sim2.getOwnedIslandCount(1);
      document.getElementById("top-p2-islands").textContent = `${c1} ${c1 === 1 ? "Island" : "Islands"}`;
    }
    for (let i = 0; i < sim2.playerCount; i++) {
      const p = sim2.players[i];
      const prefix = i === 0 ? "p1" : "p2";
      const activeCrew = sim2.getActiveCrew(p);
      document.getElementById(`${prefix}-name`).textContent = p.name;
      const crewLabel = activeCrew < p.crew ? `Crew: ${activeCrew}/${p.crew}` : `Crew: ${p.crew}`;
      document.getElementById(`${prefix}-crew`).textContent = crewLabel;
      const hpPct = Math.round(p.hp / p.maxHp * 100);
      document.getElementById(`${prefix}-hp-val`).textContent = `${Math.round(p.hp)}/${Math.round(p.maxHp)}`;
      document.getElementById(`${prefix}-hp-bar`).style.width = `${hpPct}%`;
      document.getElementById(`${prefix}-en-val`).textContent = `${Math.round(p.energy)}%`;
      document.getElementById(`${prefix}-en-bar`).style.width = `${Math.round(p.energy)}%`;
      document.getElementById(`${prefix}-sat-val`).textContent = `${Math.round(p.satisfaction)}%`;
      document.getElementById(`${prefix}-sat-bar`).style.width = `${Math.round(p.satisfaction)}%`;
      const cannonWrap = document.getElementById(`${prefix}-cannon-wrap`);
      const cannonVal = document.getElementById(`${prefix}-cannon-val`);
      const cannonBar = document.getElementById(`${prefix}-cannon-bar`);
      const primaryBtn = document.getElementById(`${prefix}-primary-btn`);
      const reloading = p.cannonCooldown > 0.02 && p.cannonCooldownMax > 0;
      const reloadPct = reloading ? Math.max(0, Math.min(100, (1 - p.cannonCooldown / p.cannonCooldownMax) * 100)) : 100;
      if (cannonWrap && cannonVal && cannonBar) {
        cannonWrap.classList.toggle("reloading", reloading);
        cannonWrap.classList.toggle("ready", !reloading);
        cannonVal.textContent = reloading ? `Cannons: ${p.cannonCooldown.toFixed(1)}s` : "Cannons: Ready";
        cannonBar.style.width = `${reloadPct.toFixed(1)}%`;
      }
      if (primaryBtn) {
        primaryBtn.classList.toggle("reloading", reloading);
        primaryBtn.style.setProperty("--reload-pct", `${reloadPct.toFixed(1)}%`);
      }
      document.getElementById(`${prefix}-food`).textContent = `${Math.floor(p.food)}`;
      document.getElementById(`${prefix}-drinks`).textContent = `${Math.floor(p.drinks)}`;
      document.getElementById(`${prefix}-supplies`).textContent = `${Math.floor(p.supplies)}`;
      document.getElementById(`${prefix}-gold`).textContent = `${Math.floor(p.gold)}`;
      document.getElementById(`${prefix}-speed`).textContent = `Lv.${p.speedLevel}`;
      const fleetEl = document.getElementById(`${prefix}-fleet`);
      if (fleetEl) {
        fleetEl.textContent = `${sim2.getPlayerEscorts(i).length}/${MAX_ESCORT_SHIPS}`;
      }
      const lockBtn = document.getElementById(`${prefix}-lock-btn`);
      if (lockBtn) {
        lockBtn.classList.toggle("active", p.lockedTargetOwnerId !== null);
      }
      const stormFx = document.getElementById(`${prefix}-storm-fx`);
      if (stormFx) {
        stormFx.style.opacity = (p.inStormIntensity * 0.85).toFixed(2);
      }
      const weatherEl = document.getElementById(`${prefix}-weather`);
      if (weatherEl) {
        if (p.inStormIntensity > 0.16) {
          const isTail = p.stormWindAlign > 0.3;
          const isHead = p.stormWindAlign < -0.3;
          weatherEl.textContent = isTail ? `STORM: ${p.stormName} \u2022 Tailwind +Speed` : isHead ? `STORM: ${p.stormName} \u2022 Headwind` : `STORM: ${p.stormName} \u2022 Crosswind`;
          weatherEl.classList.add("visible");
          weatherEl.classList.toggle("tailwind", isTail);
          weatherEl.classList.toggle("headwind", isHead);
        } else if (sim2.swellIntensity > 0.45) {
          weatherEl.textContent = "Heavy Ocean Swell";
          weatherEl.classList.add("visible");
          weatherEl.classList.remove("tailwind", "headwind");
        } else {
          weatherEl.classList.remove("visible", "tailwind", "headwind");
        }
      }
      const artKey = p.artifacts.join(",");
      if (artKey !== this.lastArtifactKeys[i]) {
        this.lastArtifactKeys[i] = artKey;
        const artRow = document.getElementById(`${prefix}-artifacts`);
        if (artRow) {
          artRow.classList.toggle("has-items", p.artifacts.length > 0);
          artRow.innerHTML = p.artifacts.map((aid) => {
            const def = ARTIFACTS[aid];
            return `<span class="artifact-badge" style="border-color:${def.color};color:${def.color}" title="${def.name}: ${def.description}">${ARTIFACT_ICONS[aid]}<span>${def.shortName}</span></span>`;
          }).join("");
        }
      }
      document.getElementById(`${prefix}-repair-btn`).classList.toggle("active", p.repairing);
      const alertEl = document.getElementById(`${prefix}-alert`);
      if (p.alert) {
        alertEl.textContent = p.alert.text;
        alertEl.classList.add("visible");
        alertEl.classList.toggle("info", p.alert.kind === "info");
      } else {
        alertEl.classList.remove("visible");
      }
      const raidBox = document.getElementById(`${prefix}-raid-box`);
      if (p.activeRaidIslandId !== null) {
        const isl = sim2.islands[p.activeRaidIslandId];
        const atkPow = Math.round(sim2.getPlayerCombatPower(p));
        const defPow = Math.round(sim2.getIslandDefensePower(isl, p.id));
        raidBox.classList.add("visible");
        document.getElementById(`${prefix}-raid-title`).textContent = `Raid: ${isl.name}`;
        document.getElementById(`${prefix}-raid-atk`).textContent = `Power ${atkPow} (Crew ${activeCrew})`;
        document.getElementById(`${prefix}-raid-def`).textContent = `Def ${defPow} (Garr. ${isl.garrison})`;
        document.getElementById(`${prefix}-raid-bar`).style.width = `${Math.round(isl.raidProgress * 100)}%`;
      } else {
        raidBox.classList.remove("visible");
      }
      const promptEl = document.getElementById(`${prefix}-prompt`);
      if (p.contextPrompt) {
        promptEl.textContent = p.contextPrompt;
        promptEl.classList.add("visible");
      } else {
        promptEl.classList.remove("visible");
      }
    }
    this.drawMinimap(sim2);
  }
  drawMinimap(sim2) {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0c3b5e";
    ctx.fillRect(0, 0, w, h);
    const toMap = (v, size) => (v + WORLD_HALF_SIZE) / (WORLD_HALF_SIZE * 2) * (size - 16) + 8;
    const radiusScale = (w - 16) / (WORLD_HALF_SIZE * 2);
    for (const s of sim2.storms) {
      const sx = toMap(s.x, w);
      const sy = toMap(s.z, h);
      const sr = Math.max(7, s.radius * radiusScale);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.beginPath();
      ctx.arc(0, 0, sr, 0, Math.PI * 2);
      ctx.fillStyle = s.lightningFlash > 0.2 ? "rgba(170, 224, 255, 0.34)" : "rgba(18, 42, 68, 0.56)";
      ctx.fill();
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = s.lightningFlash > 0.2 ? "#e6f8ff" : "rgba(126, 214, 255, 0.85)";
      ctx.beginPath();
      ctx.arc(0, 0, sr, sim2.elapsed * 0.8, sim2.elapsed * 0.8 + Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.rotate(s.windAngle);
      ctx.strokeStyle = "rgba(175, 232, 255, 0.85)";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(-sr * 0.42, 0);
      ctx.lineTo(sr * 0.42, 0);
      ctx.lineTo(sr * 0.16, -sr * 0.22);
      ctx.moveTo(sr * 0.42, 0);
      ctx.lineTo(sr * 0.16, sr * 0.22);
      ctx.stroke();
      ctx.restore();
    }
    for (const isl of sim2.islands) {
      const mx = toMap(isl.x, w);
      const my = toMap(isl.z, h);
      const r = Math.max(3.6, isl.radius / WORLD_HALF_SIZE * w * 0.58);
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.fillStyle = getOwnerColorCss(isl.owner);
      ctx.fill();
      ctx.lineWidth = isl.underRaidBy !== null ? 2.4 : 1;
      ctx.strokeStyle = isl.underRaidBy !== null ? "#ffffff" : "#102438";
      ctx.stroke();
    }
    const pulse = 0.55 + 0.45 * Math.sin(sim2.elapsed * 4.5);
    for (const ti of sim2.treasureIslands) {
      if (!ti.discovered) continue;
      const mx = toMap(ti.x, w);
      const my = toMap(ti.z, h);
      ctx.save();
      ctx.translate(mx, my);
      if (!ti.looted) {
        ctx.beginPath();
        ctx.arc(0, 0, 5.2 + pulse * 1.8, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 213, 79, ${(0.22 + pulse * 0.22).toFixed(2)})`;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(0, -4.8);
      ctx.lineTo(4, 0);
      ctx.lineTo(0, 4.8);
      ctx.lineTo(-4, 0);
      ctx.closePath();
      ctx.fillStyle = ti.looted ? "#6e757c" : "#ffd54f";
      ctx.fill();
      ctx.lineWidth = 1.3;
      ctx.strokeStyle = ti.looted ? "#2c3640" : "#fff8dc";
      ctx.stroke();
      ctx.restore();
    }
    for (const m of sim2.monsters) {
      if (m.hp <= 0) continue;
      const mx = toMap(m.x, w);
      const my = toMap(m.z, h);
      ctx.beginPath();
      ctx.arc(mx, my, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = "#e87a3d";
      ctx.fill();
    }
    for (const ms of sim2.merchants) {
      const mx = toMap(ms.x, w);
      const my = toMap(ms.z, h);
      ctx.save();
      ctx.translate(mx, my);
      ctx.fillStyle = "#ffd54f";
      ctx.fillRect(-2.8, -2.8, 5.6, 5.6);
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = "#1abc9c";
      ctx.strokeRect(-2.8, -2.8, 5.6, 5.6);
      ctx.restore();
    }
    for (const ai of sim2.aiCaptains) {
      if (ai.respawnTimer > 0) continue;
      const mx = toMap(ai.x, w);
      const my = toMap(ai.z, h);
      ctx.save();
      ctx.translate(mx, my);
      ctx.beginPath();
      ctx.moveTo(0, -3.8);
      ctx.lineTo(3.4, 0);
      ctx.lineTo(0, 3.8);
      ctx.lineTo(-3.4, 0);
      ctx.closePath();
      ctx.fillStyle = ai.colorCss;
      ctx.fill();
      ctx.lineWidth = 1.1;
      ctx.strokeStyle = "#091523";
      ctx.stroke();
      ctx.restore();
    }
    for (const esc of sim2.escorts) {
      if (esc.hp <= 0) continue;
      const mx = toMap(esc.x, w);
      const my = toMap(esc.z, h);
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(-esc.yaw);
      ctx.beginPath();
      ctx.moveTo(0, -3.4);
      ctx.lineTo(2.6, 2.8);
      ctx.lineTo(-2.6, 2.8);
      ctx.closePath();
      ctx.fillStyle = getOwnerColorCss(esc.ownerId);
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = "#fff5dc";
      ctx.stroke();
      ctx.restore();
    }
    for (let i = 0; i < sim2.playerCount; i++) {
      const p = sim2.players[i];
      const locked = sim2.getLockedTargetInfo(p);
      if (locked) {
        const lx = toMap(locked.x, w);
        const ly = toMap(locked.z, h);
        ctx.save();
        ctx.beginPath();
        ctx.arc(lx, ly, 6 + pulse * 1.4, 0, Math.PI * 2);
        ctx.strokeStyle = "#ff5e57";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.restore();
      }
      const mx = toMap(p.x, w);
      const my = toMap(p.z, h);
      ctx.save();
      ctx.translate(mx, my);
      ctx.rotate(-p.yaw);
      ctx.beginPath();
      ctx.moveTo(0, -5.5);
      ctx.lineTo(4, 4.5);
      ctx.lineTo(-4, 4.5);
      ctx.closePath();
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = TEAM_HEX[i];
      ctx.stroke();
      ctx.restore();
    }
  }
  renderGameOver(sim2) {
    const title = document.getElementById("winner-title");
    const reason = document.getElementById("winner-reason");
    const stats = document.getElementById("winner-stats");
    if (sim2.winnerId === -1) {
      title.textContent = "Draw!";
    } else if (sim2.winnerId === 0 || sim2.winnerId === 1) {
      title.textContent = `${sim2.players[sim2.winnerId].name} Wins!`;
    } else {
      const ai = sim2.aiCaptains[sim2.winnerId - 2];
      title.textContent = `${ai ? ai.name : "AI Rival"} Wins!`;
    }
    reason.textContent = sim2.winReason;
    if (sim2.playerCount === 1) {
      const p0 = sim2.players[0];
      let topAi = sim2.aiCaptains[0] || null;
      let topAiScore = topAi ? sim2.getAIImperialScore(topAi) : -1;
      for (const ai of sim2.aiCaptains) {
        const sc = sim2.getAIImperialScore(ai);
        if (sc > topAiScore) {
          topAiScore = sc;
          topAi = ai;
        }
      }
      const p0Card = `
        <div class="help-box">
          <h3 style="color:${TEAM_HEX[0]}">${p0.name}</h3>
          Islands: <b>${sim2.getOwnedIslandCount(0)}</b><br/>
          Ship Crew: <b>${p0.crew}</b><br/>
          Gold: <b>${Math.floor(p0.gold)}</b> \u2022 Trades: <b>${p0.tradesCompleted}</b><br/>
          Artifacts Held: <b>${p0.artifacts.length}</b><br/>
          Prisoners Captured: <b>${p0.prisonersCaptured}</b><br/>
          Empire Score: <b>${sim2.getImperialScore(0)}</b>
        </div>
      `;
      const aiCard = topAi ? `
          <div class="help-box">
            <h3 style="color:${topAi.colorCss}">${topAi.name} (Top AI)</h3>
            Islands: <b>${sim2.getOwnedIslandCount(topAi.ownerId)}</b><br/>
            Ship Crew: <b>${topAi.crew}</b><br/>
            Gold: <b>${Math.floor(topAi.gold)}</b><br/>
            Supplies: <b>${Math.floor(topAi.supplies)}</b><br/>
            Strength Tier: <b>${topAi.tier.charAt(0).toUpperCase() + topAi.tier.slice(1)}</b><br/>
            Empire Score: <b>${topAiScore}</b>
          </div>
        ` : "";
      stats.innerHTML = p0Card + aiCard;
      return;
    }
    stats.innerHTML = sim2.players.map((p, idx) => {
      const oid = idx;
      return `
          <div class="help-box">
            <h3 style="color:${TEAM_HEX[oid]}">${p.name}</h3>
            Islands: <b>${sim2.getOwnedIslandCount(oid)}</b><br/>
            Ship Crew: <b>${p.crew}</b><br/>
            Gold: <b>${Math.floor(p.gold)}</b> \u2022 Trades: <b>${p.tradesCompleted}</b><br/>
            Artifacts Held: <b>${p.artifacts.length}</b><br/>
            Prisoners Captured: <b>${p.prisonersCaptured}</b><br/>
            Empire Score: <b>${sim2.getImperialScore(oid)}</b>
          </div>
        `;
    }).join("");
  }
};

// src/shaderWarmup.ts
import * as THREE2 from "three";
async function warmupShaders({
  renderer: renderer2,
  scene,
  camera,
  deferredObjects = []
}) {
  const savedState = [];
  const liveVisibleLights = /* @__PURE__ */ new Set();
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE2.Light) liveVisibleLights.add(obj);
  });
  const stagingGroup = new THREE2.Group();
  stagingGroup.name = "_ShaderWarmupStaging";
  for (const obj of deferredObjects) {
    if (!obj.parent) stagingGroup.add(obj);
  }
  if (stagingGroup.children.length > 0) scene.add(stagingGroup);
  try {
    scene.traverse((obj) => {
      if (obj instanceof THREE2.Light) {
        if (obj.visible && !liveVisibleLights.has(obj)) {
          savedState.push({
            obj,
            visible: obj.visible,
            frustumCulled: obj.frustumCulled
          });
          obj.visible = false;
        }
        return;
      }
      if (obj instanceof THREE2.Camera) return;
      if (!obj.visible || obj.frustumCulled) {
        savedState.push({
          obj,
          visible: obj.visible,
          frustumCulled: obj.frustumCulled
        });
        obj.visible = true;
        obj.frustumCulled = false;
      }
    });
    await renderer2.compileAsync(scene, camera);
    renderer2.render(scene, camera);
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    for (const entry of savedState) {
      entry.obj.visible = entry.visible;
      entry.obj.frustumCulled = entry.frustumCulled;
    }
    if (stagingGroup.parent) {
      for (const child of [...stagingGroup.children]) stagingGroup.remove(child);
      scene.remove(stagingGroup);
    }
  }
}

// src/simulation.ts
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function dist2D(ax, az, bx, bz) {
  return Math.hypot(ax - bx, az - bz);
}
function normalizeAngle(a) {
  let out = a;
  while (out > Math.PI) out -= Math.PI * 2;
  while (out < -Math.PI) out += Math.PI * 2;
  return out;
}
var GameSimulation = class {
  screen = "title";
  timeRemaining = MATCH_DURATION_SEC;
  elapsed = 0;
  winnerId = -1;
  winReason = "";
  aiCount = 4;
  difficulty = "moderate";
  playerCount = 2;
  players;
  escorts = [];
  nextEscortId = 1;
  sinkingShips = [];
  nextSinkId = 1;
  aiCaptains = [];
  islands = [];
  treasureIslands = [];
  monsters = [];
  merchants = [];
  storms = [];
  swellIntensity = 0;
  swellAngle = 0.62;
  events = [];
  constructor() {
    this.players = [this.createPlayer(0, "Captain Rowan"), this.createPlayer(1, "Captain Thorne")];
    this.resetWorld("Captain Rowan", "Captain Thorne", 4, "moderate");
  }
  createPlayer(id, name) {
    const startX = PLAYER_START_X[id];
    const startZ = PLAYER_START_Z[id];
    const startYaw = id === 0 ? 0.25 : -0.25;
    return {
      id,
      name,
      x: startX,
      z: startZ,
      yaw: startYaw,
      speed: 0,
      hp: 100,
      maxHp: 100,
      crew: 12,
      brawlIncapacitated: 0,
      brawlTimer: 0,
      repairing: false,
      repairTickTimer: 0,
      boostHeat: 0,
      food: STARTING_FOOD,
      drinks: STARTING_DRINKS,
      supplies: 30,
      gold: STARTING_GOLD,
      weaponsBonus: 0,
      energy: 82,
      satisfaction: 80,
      speedLevel: 1,
      cannonCooldown: 0,
      cannonCooldownMax: PLAYER_CANNON_COOLDOWN,
      boardingCooldown: 0,
      tradeCooldown: 0,
      prisonersCaptured: 0,
      monstersDefeated: 0,
      tradesCompleted: 0,
      treasureGold: 0,
      artifacts: [],
      shake: 0,
      alert: null,
      activeRaidIslandId: null,
      contextPrompt: "",
      turnVel: 0,
      inStormIntensity: 0,
      stormWindAlign: 0,
      stormName: "",
      stormAlertCooldown: 0,
      waveHeave: 0,
      wavePitch: 0,
      waveRoll: 0,
      lockedTargetOwnerId: null,
      sinking: null
    };
  }
  hasArtifact(p, artifactId) {
    return p.artifacts.includes(artifactId);
  }
  generateTreasureIslands() {
    const shuffledArtifacts = ARTIFACT_IDS.slice();
    for (let i = shuffledArtifacts.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffledArtifacts[i];
      shuffledArtifacts[i] = shuffledArtifacts[j];
      shuffledArtifacts[j] = tmp;
    }
    const placed = [];
    for (let q = 0; q < TREASURE_QUADRANT_ANCHORS.length; q++) {
      const pool = TREASURE_QUADRANT_ANCHORS[q];
      const base = pool[Math.floor(Math.random() * pool.length)];
      const radius = 9.8;
      let chosenX = base.x;
      let chosenZ = base.z;
      for (let attempt = 0; attempt < 24; attempt++) {
        const jx = (Math.random() - 0.5) * 28;
        const jz = (Math.random() - 0.5) * 28;
        const cx = clamp(base.x + jx, -WORLD_HALF_SIZE + 20, WORLD_HALF_SIZE - 20);
        const cz = clamp(base.z + jz, -WORLD_HALF_SIZE + 20, WORLD_HALF_SIZE - 20);
        let clear = true;
        for (const isl of this.islands) {
          if (dist2D(cx, cz, isl.x, isl.z) < isl.radius + radius + 16) {
            clear = false;
            break;
          }
        }
        if (clear) {
          for (let pi = 0; pi < this.playerCount; pi++) {
            const p = this.players[pi];
            if (dist2D(cx, cz, p.x, p.z) < 42) {
              clear = false;
              break;
            }
          }
        }
        if (clear) {
          for (const other of placed) {
            if (dist2D(cx, cz, other.x, other.z) < 60) {
              clear = false;
              break;
            }
          }
        }
        if (clear) {
          chosenX = Math.round(cx * 10) / 10;
          chosenZ = Math.round(cz * 10) / 10;
          break;
        }
      }
      const dockAngle = Math.atan2(-chosenZ, -chosenX);
      placed.push({
        id: q,
        name: TREASURE_ISLAND_NAMES[q] || `Hidden Isle ${q + 1}`,
        x: chosenX,
        z: chosenZ,
        radius,
        dockAngle,
        dockX: chosenX + Math.cos(dockAngle) * (radius + 3),
        dockZ: chosenZ + Math.sin(dockAngle) * (radius + 3),
        artifactId: shuffledArtifacts[q % shuffledArtifacts.length],
        discovered: false,
        discoveredBy: -1,
        looted: false,
        lootedBy: -1
      });
    }
    return placed;
  }
  pickStrengthTier(weights) {
    const r = Math.random();
    if (r < weights[0]) return "weak";
    if (r < weights[0] + weights[1]) return "average";
    return "strong";
  }
  generateAICaptains(count, difficulty) {
    const diffCfg = DIFFICULTY_SETTINGS[difficulty];
    const names = AI_CAPTAIN_NAMES.slice();
    for (let i = names.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = names[i];
      names[i] = names[j];
      names[j] = tmp;
    }
    const result = [];
    for (let i = 0; i < count; i++) {
      let tier;
      if (count >= 3 && i === 0) {
        tier = difficulty === "easy" ? "weak" : difficulty === "competitive" ? "strong" : "average";
      } else if (count >= 3 && i === 1) {
        tier = difficulty === "easy" ? "average" : difficulty === "competitive" ? "strong" : "strong";
      } else if (count >= 4 && i === count - 1) {
        tier = difficulty === "competitive" ? "average" : "weak";
      } else {
        tier = this.pickStrengthTier(diffCfg.tierWeights);
      }
      const palette = AI_PALETTE[i % AI_PALETTE.length];
      const spawn = AI_SPAWN_POINTS[i % AI_SPAWN_POINTS.length];
      const sx = clamp(spawn.x + (Math.random() - 0.5) * 18, -WORLD_HALF_SIZE + 26, WORLD_HALF_SIZE - 26);
      const sz = clamp(spawn.z + (Math.random() - 0.5) * 18, -WORLD_HALF_SIZE + 26, WORLD_HALF_SIZE - 26);
      const crew = tier === "weak" ? 6 + Math.floor(Math.random() * 4) : tier === "average" ? 10 + Math.floor(Math.random() * 4) : 14 + Math.floor(Math.random() * 5);
      const maxCrew = tier === "weak" ? 22 : tier === "average" ? 30 : 40;
      const maxHp = tier === "weak" ? 85 : tier === "average" ? 105 : 128;
      const skill = tier === "weak" ? 0.65 + Math.random() * 0.16 : tier === "average" ? 0.9 + Math.random() * 0.18 : 1.15 + Math.random() * 0.22;
      const speedLevel = tier === "weak" ? 1 : tier === "average" ? Math.random() < 0.4 ? 2 : 1 : Math.random() < 0.45 ? 3 : 2;
      result.push({
        id: i,
        ownerId: 2 + i,
        name: names[i % names.length],
        colorHex: palette.hex,
        colorCss: palette.css,
        tier,
        skill,
        x: sx,
        z: sz,
        homeX: sx,
        homeZ: sz,
        yaw: Math.atan2(sx, sz),
        speed: 0,
        turnVel: 0,
        hp: maxHp,
        maxHp,
        crew,
        maxCrew,
        food: 35,
        drinks: 28,
        supplies: 30,
        gold: 55,
        weaponsBonus: tier === "strong" ? 1 : 0,
        energy: 90,
        satisfaction: 88,
        speedLevel,
        cannonCooldown: 2.5,
        boardingCooldown: 0,
        tradeCooldown: 0,
        activeRaidIslandId: null,
        targetType: "explore",
        targetId: -1,
        targetX: 0,
        targetZ: 0,
        decisionTimer: 0.4 + i * 0.25,
        respawnTimer: 0,
        inStormIntensity: 0,
        waveHeave: 0,
        wavePitch: 0,
        waveRoll: 0
      });
    }
    return result;
  }
  resetWorld(p1Name, p2Name, aiCount = this.aiCount, difficulty = this.difficulty, playerCount = this.playerCount) {
    const clean1 = p1Name.trim() || "Captain Rowan";
    const clean2 = p2Name.trim() || "Captain Thorne";
    this.aiCount = clamp(Math.round(aiCount), 1, MAX_AI_CAPTAINS);
    this.difficulty = difficulty;
    this.playerCount = playerCount === 1 ? 1 : 2;
    const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];
    this.players = [this.createPlayer(0, clean1), this.createPlayer(1, clean2)];
    this.escorts = [];
    this.nextEscortId = 1;
    this.sinkingShips = [];
    this.nextSinkId = 1;
    this.timeRemaining = MATCH_DURATION_SEC;
    this.elapsed = 0;
    this.winnerId = -1;
    this.winReason = "";
    this.events.length = 0;
    this.islands = ISLAND_DEFS.map((def) => ({
      id: def.id,
      name: def.name,
      x: def.x,
      z: def.z,
      radius: def.radius,
      dockAngle: def.dockAngle,
      dockX: def.x + Math.cos(def.dockAngle) * (def.radius + 3.2),
      dockZ: def.z + Math.sin(def.dockAngle) * (def.radius + 3.2),
      biome: def.biome,
      foodRate: def.foodRate,
      drinkRate: def.drinkRate,
      supplyRate: def.supplyRate,
      owner: -1,
      garrison: def.initialGarrison,
      storedFood: 4,
      storedDrinks: 3,
      storedSupplies: 8,
      droppedWeapons: 0,
      underRaidBy: null,
      raidProgress: 0,
      raidTickTimer: 0,
      initialDefenders: def.initialGarrison,
      raidAttackerStartCrew: 0
    }));
    this.treasureIslands = this.generateTreasureIslands();
    const activeMonsterHomes = MONSTER_HOMES.slice(0, diffCfg.monsterCount);
    this.monsters = activeMonsterHomes.map((home, i) => ({
      id: i,
      x: home.x,
      z: home.z,
      homeX: home.x,
      homeZ: home.z,
      patrolAngle: i * 1.4,
      yaw: 0,
      hp: 80,
      maxHp: 80,
      respawnTimer: 0,
      attackCooldown: 0,
      bobPhase: i * 1.7
    }));
    this.merchants = MERCHANT_DEFS.map((def) => {
      const startIsl = this.islands[def.route[0]] || this.islands[0];
      const nextIsl = this.islands[def.route[1 % def.route.length]] || this.islands[0];
      const sx = startIsl.x + Math.cos(startIsl.dockAngle) * (startIsl.radius + 17);
      const sz = startIsl.z + Math.sin(startIsl.dockAngle) * (startIsl.radius + 17);
      const nx = nextIsl.x + Math.cos(nextIsl.dockAngle) * (nextIsl.radius + 17);
      const nz = nextIsl.z + Math.sin(nextIsl.dockAngle) * (nextIsl.radius + 17);
      return {
        id: def.id,
        name: def.name,
        x: clamp(sx, -WORLD_HALF_SIZE + 16, WORLD_HALF_SIZE - 16),
        z: clamp(sz, -WORLD_HALF_SIZE + 16, WORLD_HALF_SIZE - 16),
        yaw: Math.atan2(-(nx - sx), -(nz - sz)),
        speed: def.speed,
        crew: def.crew,
        offerType: def.offerType,
        route: def.route.slice(),
        waypointIndex: 1 % def.route.length,
        dwellTimer: 1.5,
        tradeCooldowns: [0, 0],
        waveHeave: 0,
        wavePitch: 0,
        waveRoll: 0
      };
    });
    this.swellIntensity = 0;
    this.swellAngle = 0.62;
    const activeStormDefs = STORM_DEFS.slice(0, diffCfg.stormCount);
    this.storms = activeStormDefs.map((def, idx) => {
      const x = clamp(
        def.orbitCenterX + Math.cos(def.orbitPhase) * def.orbitRadiusX,
        -WORLD_HALF_SIZE + def.radius + 10,
        WORLD_HALF_SIZE - def.radius - 10
      );
      const z = clamp(
        def.orbitCenterZ + Math.sin(def.orbitPhase * 1.15) * def.orbitRadiusZ,
        -WORLD_HALF_SIZE + def.radius + 10,
        WORLD_HALF_SIZE - def.radius - 10
      );
      return {
        id: def.id,
        name: def.name,
        x,
        z,
        radius: def.radius,
        windAngle: def.windAngle,
        windStrength: def.windStrength * diffCfg.stormStrengthMult,
        intensity: 0.85,
        lightningTimer: 2.2 + idx * 1.4,
        lightningFlash: 0,
        orbitCenterX: def.orbitCenterX,
        orbitCenterZ: def.orbitCenterZ,
        orbitRadiusX: def.orbitRadiusX,
        orbitRadiusZ: def.orbitRadiusZ,
        orbitPhase: def.orbitPhase,
        orbitSpeed: def.orbitSpeed
      };
    });
    this.aiCaptains = this.generateAICaptains(this.aiCount, this.difficulty);
  }
  startMatch(p1Name, p2Name, aiCount = this.aiCount, difficulty = this.difficulty, playerCount = this.playerCount) {
    this.resetWorld(p1Name, p2Name, aiCount, difficulty, playerCount);
    this.screen = "playing";
    const diffLabel = DIFFICULTY_SETTINGS[this.difficulty].label;
    const msg = `Voyage begun (${this.aiCount} AI Rivals \u2022 ${diffLabel})! Watch crew counts & storm fronts!`;
    this.setAlert(this.players[0], msg, "info", 4.4);
    if (this.playerCount === 2) {
      this.setAlert(this.players[1], msg, "info", 4.4);
    }
  }
  drainEvents() {
    if (this.events.length === 0) return [];
    const copy = this.events.slice();
    this.events.length = 0;
    return copy;
  }
  getActiveCrew(p) {
    const repairUsed = p.repairing ? Math.min(REPAIR_CREW_ASSIGNED, Math.max(0, p.crew - 1)) : 0;
    return Math.max(0, p.crew - repairUsed - p.brawlIncapacitated);
  }
  computeCombatPower(crew, energy, satisfaction, weaponsBonus = 0) {
    const energyMult = 0.5 + 0.5 * clamp(energy / 100, 0, 1);
    const satMult = 0.5 + 0.5 * clamp(satisfaction / 100, 0, 1);
    const weaponMult = 1 + weaponsBonus * 0.12;
    return crew * energyMult * satMult * weaponMult;
  }
  getEscortsByOwner(ownerId) {
    return this.escorts.filter((e) => e.ownerId === ownerId && e.hp > 0);
  }
  getPlayerEscorts(playerId) {
    return this.getEscortsByOwner(playerId);
  }
  getPlayerCombatPower(p) {
    const escortBonus = 1 + this.getPlayerEscorts(p.id).length * 0.15;
    return this.computeCombatPower(this.getActiveCrew(p), p.energy, p.satisfaction, p.weaponsBonus) * escortBonus;
  }
  getLockedTargetInfo(p) {
    if (p.lockedTargetOwnerId === null) return null;
    const tid = p.lockedTargetOwnerId;
    if (tid === 0 || tid === 1) {
      if (tid === p.id || this.playerCount === 1) return null;
      const rival = this.players[tid];
      return {
        ownerId: rival.id,
        name: rival.name,
        x: rival.x,
        z: rival.z,
        hp: rival.hp,
        maxHp: rival.maxHp,
        crew: rival.crew,
        dist: dist2D(p.x, p.z, rival.x, rival.z)
      };
    }
    const ai = this.aiCaptains[tid - 2];
    if (!ai || ai.respawnTimer > 0) return null;
    return {
      ownerId: ai.ownerId,
      name: ai.name,
      x: ai.x,
      z: ai.z,
      hp: ai.hp,
      maxHp: ai.maxHp,
      crew: ai.crew,
      dist: dist2D(p.x, p.z, ai.x, ai.z)
    };
  }
  validateLockOn(p) {
    if (p.lockedTargetOwnerId === null) return;
    const info = this.getLockedTargetInfo(p);
    if (!info || info.dist > LOCK_ON_BREAK_RANGE) {
      p.lockedTargetOwnerId = null;
    }
  }
  triggerLockOn(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.lockedTargetOwnerId !== null) {
      p.lockedTargetOwnerId = null;
      this.setAlert(p, "Target lock disengaged.", "info", 1.5);
      return;
    }
    let bestOwner = null;
    let bestName = "";
    let bestDist = LOCK_ON_RANGE;
    if (this.playerCount === 2) {
      const rival = this.players[playerId === 0 ? 1 : 0];
      const rd = dist2D(p.x, p.z, rival.x, rival.z);
      if (rd <= bestDist) {
        bestDist = rd;
        bestOwner = rival.id;
        bestName = rival.name;
      }
    }
    for (const ai of this.aiCaptains) {
      if (ai.respawnTimer > 0) continue;
      const d = dist2D(p.x, p.z, ai.x, ai.z);
      if (d <= bestDist) {
        bestDist = d;
        bestOwner = ai.ownerId;
        bestName = ai.name;
      }
    }
    if (bestOwner !== null) {
      p.lockedTargetOwnerId = bestOwner;
      this.setAlert(p, `Locked onto ${bestName}! Cannons & escorts focused for close raid.`, "info", 2.4);
    } else {
      this.setAlert(p, "No enemy fleet in lock-on range \u2014 sail closer!", "info", 1.8);
    }
  }
  getAICombatPower(ai) {
    const escortBonus = 1 + this.getEscortsByOwner(ai.ownerId).length * 0.15;
    return this.computeCombatPower(ai.crew, ai.energy, ai.satisfaction, ai.weaponsBonus) * escortBonus;
  }
  getIslandDefensePower(isl, attackerOwnerId = -99) {
    let defEnergy = 80;
    let defSat = 80;
    let nearbyBonus = 0;
    if (isl.owner === 0 || isl.owner === 1) {
      const ownerCap = this.players[isl.owner];
      defEnergy = ownerCap.energy;
      defSat = ownerCap.satisfaction;
      if (isl.owner !== attackerOwnerId && dist2D(ownerCap.x, ownerCap.z, isl.dockX, isl.dockZ) <= DOCK_INTERACT_RADIUS + 8) {
        nearbyBonus = this.getPlayerCombatPower(ownerCap) * 0.75;
      }
    } else if (isl.owner >= 2) {
      const ownerAI = this.aiCaptains[isl.owner - 2];
      if (ownerAI && ownerAI.respawnTimer <= 0) {
        defEnergy = ownerAI.energy;
        defSat = ownerAI.satisfaction;
        if (isl.owner !== attackerOwnerId && dist2D(ownerAI.x, ownerAI.z, isl.dockX, isl.dockZ) <= DOCK_INTERACT_RADIUS + 8) {
          nearbyBonus = this.getAICombatPower(ownerAI) * 0.75;
        }
      }
    }
    return this.computeCombatPower(isl.garrison, defEnergy, defSat, 0) + nearbyBonus;
  }
  findRespawnLocation(ownerId, fromX, fromZ, fallbackX, fallbackZ) {
    let best = null;
    let bestD = Infinity;
    for (const isl of this.islands) {
      if (isl.owner !== ownerId) continue;
      const d = dist2D(fromX, fromZ, isl.dockX, isl.dockZ);
      if (d < bestD) {
        bestD = d;
        best = isl;
      }
    }
    if (best) {
      return {
        x: clamp(best.dockX + Math.cos(best.dockAngle) * 6, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14),
        z: clamp(best.dockZ + Math.sin(best.dockAngle) * 6, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14),
        islandName: best.name
      };
    }
    return { x: fallbackX, z: fallbackZ, islandName: null };
  }
  getOwnedIslandCount(owner) {
    let count = 0;
    for (const isl of this.islands) {
      if (isl.owner === owner) count++;
    }
    return count;
  }
  getImperialScore(owner) {
    const p = this.players[owner];
    const owned = this.getOwnedIslandCount(owner);
    let garrisonTotal = 0;
    for (const isl of this.islands) {
      if (isl.owner === owner) garrisonTotal += isl.garrison;
    }
    return owned * 120 + (p.crew + garrisonTotal) * 10 + Math.floor(p.supplies) + p.prisonersCaptured * 15 + p.tradesCompleted * 15 + Math.floor(p.gold);
  }
  getAIImperialScore(ai) {
    const owned = this.getOwnedIslandCount(ai.ownerId);
    let garrisonTotal = 0;
    for (const isl of this.islands) {
      if (isl.owner === ai.ownerId) garrisonTotal += isl.garrison;
    }
    return owned * 120 + (ai.crew + garrisonTotal) * 10 + Math.floor(ai.supplies) + Math.floor(ai.gold);
  }
  setAlert(p, text, kind, duration = 3.5) {
    p.alert = { text, kind, timer: duration };
  }
  nearestDock(p) {
    let best = null;
    let bestDist = DOCK_INTERACT_RADIUS;
    for (const isl of this.islands) {
      const d = dist2D(p.x, p.z, isl.dockX, isl.dockZ);
      if (d <= bestDist) {
        bestDist = d;
        best = isl;
      }
    }
    return best;
  }
  nearestTreasureDock(p) {
    let best = null;
    let bestDist = TREASURE_INTERACT_RADIUS;
    for (const ti of this.treasureIslands) {
      const d = dist2D(p.x, p.z, ti.dockX, ti.dockZ);
      if (d <= bestDist) {
        bestDist = d;
        best = ti;
      }
    }
    return best;
  }
  nearestMerchant(p) {
    let best = null;
    let bestDist = MERCHANT_TRADE_RANGE;
    for (const m of this.merchants) {
      const d = dist2D(p.x, p.z, m.x, m.z);
      if (d <= bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }
  triggerFeed(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.food < FEED_FOOD_COST) {
      this.setAlert(p, "Not enough food! Collect supplies from your islands.", "danger", 2.4);
      return;
    }
    p.food -= FEED_FOOD_COST;
    p.energy = clamp(p.energy + FEED_ENERGY_GAIN, 0, 100);
    this.setAlert(p, `Crew fed! Energy +${FEED_ENERGY_GAIN}%`, "info", 2);
    this.events.push({ type: "cheer", x: p.x, z: p.z, playerId });
  }
  triggerDrink(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.drinks < DRINK_COST) {
      this.setAlert(p, "Not enough rum! Collect more from your islands.", "danger", 2.4);
      return;
    }
    p.drinks -= DRINK_COST;
    p.satisfaction = clamp(p.satisfaction + DRINK_SAT_GAIN, 0, 100);
    if (p.brawlIncapacitated > 0 && p.satisfaction >= 35) {
      p.brawlIncapacitated = 0;
      p.brawlTimer = 0;
    }
    this.setAlert(p, `Rum served! Mood +${DRINK_SAT_GAIN}%`, "info", 2);
    this.events.push({ type: "cheer", x: p.x, z: p.z, playerId });
  }
  triggerRepairToggle(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.repairing) {
      p.repairing = false;
      this.setAlert(p, "Repairs paused. Crew ready for action.", "info", 1.8);
      return;
    }
    if (p.hp >= p.maxHp) {
      this.setAlert(p, "Ship hull is already at full strength.", "info", 1.8);
      return;
    }
    if (p.crew <= 1) {
      this.setAlert(p, "Not enough crew available for repairs!", "danger", 2.2);
      return;
    }
    p.repairing = true;
    this.setAlert(p, `Urgent hull repair started (${Math.min(REPAIR_CREW_ASSIGNED, p.crew - 1)} crew assigned).`, "info", 2.4);
    this.events.push({ type: "repair", x: p.x, z: p.z, playerId });
  }
  triggerPrimary(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const rival = this.players[playerId === 0 ? 1 : 0];
    const hasHumanRival = this.playerCount === 2;
    const tcKey = playerId === 0 ? "T" : "P";
    if (p.activeRaidIslandId !== null) {
      const retreatKey = playerId === 0 ? "Q" : "/";
      this.setAlert(p, `Raid in progress! Press [${retreatKey}] to retreat.`, "info", 2);
      return;
    }
    const treasureDock = this.nearestTreasureDock(p);
    if (treasureDock) {
      if (!treasureDock.looted) {
        this.setAlert(p, `Press [${tcKey}] to collect treasure from ${treasureDock.name}!`, "info", 2.2);
      } else {
        this.setAlert(p, `${treasureDock.name} has already been looted.`, "info", 2);
      }
      return;
    }
    const dock = this.nearestDock(p);
    if (dock) {
      if (dock.owner === playerId) {
        this.setAlert(p, `Friendly island! Press [${tcKey}] to collect supplies & reinforce garrison.`, "info", 2.2);
        return;
      }
      if (dock.owner === -1 && dock.garrison === 0) {
        const leave = Math.min(COLONIZE_MIN_GARRISON, Math.max(1, p.crew - 2));
        if (p.crew <= 1) {
          this.setAlert(p, "Not enough crew to colonize this island!", "danger", 2.4);
          return;
        }
        p.crew -= leave;
        dock.owner = playerId;
        dock.garrison = leave;
        p.food += Math.floor(dock.storedFood);
        p.drinks += Math.floor(dock.storedDrinks);
        p.supplies += Math.floor(dock.storedSupplies);
        dock.storedFood = 0;
        dock.storedDrinks = 0;
        dock.storedSupplies = 0;
        p.shake = Math.max(p.shake, 0.55);
        this.events.push({ type: "territory_shift", x: dock.x, z: dock.z, owner: playerId, playerId });
        this.events.push({ type: "coin", x: dock.dockX, z: dock.dockZ, playerId });
        this.setAlert(p, `${dock.name} colonized! (${leave} garrison stationed)`, "info", 3);
        this.checkWinCondition();
        return;
      }
      if (dock.underRaidBy !== null && dock.underRaidBy !== playerId) {
        this.setAlert(p, "Another raid is already underway on this island!", "danger", 2.2);
        return;
      }
      if (this.getActiveCrew(p) <= 0) {
        this.setAlert(p, "No active crew available to fight!", "danger", 2.2);
        return;
      }
      dock.underRaidBy = playerId;
      dock.raidProgress = 0;
      dock.raidTickTimer = 0.75;
      dock.initialDefenders = Math.max(1, dock.garrison);
      dock.raidAttackerStartCrew = p.crew;
      p.activeRaidIslandId = dock.id;
      p.speed = 0;
      this.setAlert(p, `Raid started on ${dock.name}!`, "info", 2.6);
      this.events.push({ type: "cannon", x: p.x, z: p.z, tx: dock.x, tz: dock.z, playerId });
      if ((dock.owner === 0 || dock.owner === 1) && dock.owner !== playerId) {
        const defender = this.players[dock.owner];
        this.setAlert(defender, `ALERT! ${dock.name} is under raid!`, "danger", 4.5);
        defender.shake = Math.max(defender.shake, 0.65);
        this.events.push({ type: "alert", x: dock.x, z: dock.z, playerId: dock.owner });
      }
      return;
    }
    const cannonMult = this.hasArtifact(p, "kraken_cannon") ? 1.35 : 1;
    const engageShipOwner = (targetOwner, dist) => {
      if (targetOwner === 0 || targetOwner === 1) {
        if (!hasHumanRival || targetOwner === playerId) return false;
        if (dist <= BOARDING_RANGE && p.boardingCooldown <= 0) {
          p.lockedTargetOwnerId = rival.id;
          this.resolveBoarding(p, rival);
          return true;
        }
        if (dist <= CANNON_RANGE) {
          if (p.cannonCooldown <= 0) {
            if (p.lockedTargetOwnerId === null) p.lockedTargetOwnerId = rival.id;
            this.fireBroadsideAtTarget(p, rival.x, rival.z, () => {
              const dmg = Math.round((16 + p.weaponsBonus * 3) * cannonMult);
              rival.hp = Math.max(0, rival.hp - dmg);
              rival.shake = Math.max(rival.shake, 0.7);
              this.events.push({ type: "cannon_hit", x: rival.x, z: rival.z, playerId: rival.id });
              this.setAlert(rival, `Hit by broadside fire! (-${dmg} Hull)`, "danger", 2.2);
              if (rival.hp <= 0) {
                this.handleShipSunk(rival, p);
              }
            });
          } else {
            this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, "info", 1.2);
          }
          return true;
        }
        return false;
      }
      const ai = this.aiCaptains[targetOwner - 2];
      if (!ai || ai.respawnTimer > 0) return false;
      if (dist <= BOARDING_RANGE && p.boardingCooldown <= 0) {
        p.lockedTargetOwnerId = ai.ownerId;
        this.resolvePlayerVsAIBoarding(p, ai);
        return true;
      }
      if (dist <= CANNON_RANGE) {
        if (p.cannonCooldown <= 0) {
          if (p.lockedTargetOwnerId === null) p.lockedTargetOwnerId = ai.ownerId;
          this.fireBroadsideAtTarget(p, ai.x, ai.z, () => {
            const dmg = Math.round((18 + p.weaponsBonus * 3) * cannonMult);
            ai.hp = Math.max(0, ai.hp - dmg);
            this.events.push({ type: "cannon_hit", x: ai.x, z: ai.z, playerId: p.id });
            if (ai.hp <= 0) {
              this.handleAISunk(ai, p);
            }
          });
        } else {
          this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, "info", 1.2);
        }
        return true;
      }
      return false;
    };
    this.validateLockOn(p);
    const locked = this.getLockedTargetInfo(p);
    if (locked && locked.dist <= CANNON_RANGE) {
      if (engageShipOwner(locked.ownerId, locked.dist)) return;
    }
    let bestTarget = null;
    if (hasHumanRival) {
      const rd = dist2D(p.x, p.z, rival.x, rival.z);
      if (rd <= CANNON_RANGE) {
        bestTarget = { kind: "ship", ownerId: rival.id, dist: rd };
      }
    }
    for (const ai of this.aiCaptains) {
      if (ai.respawnTimer > 0) continue;
      const d = dist2D(p.x, p.z, ai.x, ai.z);
      if (d <= CANNON_RANGE && (!bestTarget || d < bestTarget.dist)) {
        bestTarget = { kind: "ship", ownerId: ai.ownerId, dist: d };
      }
    }
    for (const m of this.monsters) {
      if (m.hp <= 0) continue;
      const d = dist2D(p.x, p.z, m.x, m.z);
      if (d <= CANNON_RANGE + 4 && (!bestTarget || d < bestTarget.dist)) {
        bestTarget = { kind: "monster", monster: m, dist: d };
      }
    }
    if (bestTarget) {
      if (bestTarget.kind === "ship") {
        if (engageShipOwner(bestTarget.ownerId, bestTarget.dist)) return;
      } else {
        const m = bestTarget.monster;
        if (p.cannonCooldown <= 0) {
          this.fireBroadsideAtTarget(p, m.x, m.z, () => {
            const dmg = Math.round((28 + p.weaponsBonus * 4) * cannonMult);
            m.hp -= dmg;
            this.events.push({ type: "cannon_hit", x: m.x, z: m.z, playerId });
            if (m.hp <= 0) {
              m.hp = 0;
              m.respawnTimer = 28;
              p.monstersDefeated++;
              p.food += 8;
              p.supplies += 20;
              p.gold += 35;
              this.events.push({ type: "coin", x: m.x, z: m.z, playerId });
              this.setAlert(p, "Sea monster defeated! +8 Food, +20 Supplies, +35 Gold", "info", 3);
            }
          });
        } else {
          this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, "info", 1.2);
        }
        return;
      }
    }
    const nearOutOfRangeAI = this.nearestAI(p.x, p.z, LOCK_ON_RANGE);
    const rivalNearOutOfRange = hasHumanRival && dist2D(p.x, p.z, rival.x, rival.z) <= LOCK_ON_RANGE ? rival : null;
    if (locked || nearOutOfRangeAI || rivalNearOutOfRange) {
      const targetName = locked ? locked.name : nearOutOfRangeAI ? nearOutOfRangeAI.name : rivalNearOutOfRange.name;
      const lockKey = playerId === 0 ? "G" : "O";
      this.setAlert(p, `${targetName} is just outside cannon range \u2014 sail closer! ([${lockKey}] Lock)`, "info", 1.8);
      return;
    }
    if (p.cannonCooldown <= 0) {
      const sideX = p.x + Math.cos(p.yaw) * 14;
      const sideZ = p.z - Math.sin(p.yaw) * 14;
      p.cannonCooldown = PLAYER_WARNING_CANNON_COOLDOWN;
      p.cannonCooldownMax = PLAYER_WARNING_CANNON_COOLDOWN;
      p.shake = Math.max(p.shake, 0.35);
      this.events.push({ type: "cannon", x: p.x, z: p.z, tx: sideX, tz: sideZ, playerId });
      this.events.push({ type: "splash", x: sideX, z: sideZ, playerId });
    } else {
      this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, "info", 1.2);
    }
  }
  triggerTradeCollect(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const rival = this.players[playerId === 0 ? 1 : 0];
    const hasHumanRival = this.playerCount === 2;
    if (p.activeRaidIslandId !== null) {
      const retreatKey = playerId === 0 ? "Q" : "/";
      this.setAlert(p, `Cannot trade or collect during a raid! Press [${retreatKey}] to retreat.`, "info", 2);
      return;
    }
    const treasureDock = this.nearestTreasureDock(p);
    if (treasureDock) {
      if (!treasureDock.discovered) {
        treasureDock.discovered = true;
        treasureDock.discoveredBy = playerId;
      }
      if (treasureDock.looted) {
        this.setAlert(p, `${treasureDock.name} has already been looted.`, "info", 2.2);
        return;
      }
      treasureDock.looted = true;
      treasureDock.lootedBy = playerId;
      const alreadyHasArt = this.hasArtifact(p, treasureDock.artifactId);
      const goldGain = TREASURE_REWARD_GOLD + (alreadyHasArt ? 150 : 0);
      p.gold += goldGain;
      p.treasureGold += goldGain;
      p.food += TREASURE_REWARD_FOOD;
      p.drinks += TREASURE_REWARD_DRINKS;
      p.supplies += TREASURE_REWARD_SUPPLIES;
      const art = ARTIFACTS[treasureDock.artifactId];
      if (!alreadyHasArt) {
        p.artifacts.push(treasureDock.artifactId);
        if (treasureDock.artifactId === "siren_hull") {
          p.maxHp += 40;
          p.hp = Math.min(p.maxHp, p.hp + 40);
        }
      }
      p.shake = Math.max(p.shake, 0.85);
      this.events.push({
        type: "treasure_claim",
        x: treasureDock.dockX,
        z: treasureDock.dockZ,
        playerId,
        artifactId: treasureDock.artifactId,
        label: alreadyHasArt ? `+${goldGain} Gold Hoard!` : `+${art.name}`
      });
      this.setAlert(
        p,
        alreadyHasArt ? `Treasure Hoard Claimed! (+${goldGain} Gold, +${TREASURE_REWARD_FOOD} Food, +${TREASURE_REWARD_DRINKS} Rum, +${TREASURE_REWARD_SUPPLIES} Supplies)` : `Artifact Claimed: ${art.name}! (+${goldGain} Gold, +${TREASURE_REWARD_FOOD} Food, +${TREASURE_REWARD_DRINKS} Rum, +${TREASURE_REWARD_SUPPLIES} Supplies)`,
        "info",
        4.6
      );
      if (hasHumanRival) {
        this.setAlert(
          rival,
          `${p.name} claimed treasure from ${treasureDock.name}!`,
          "danger",
          3.6
        );
      }
      return;
    }
    const dock = this.nearestDock(p);
    if (dock && dock.owner === playerId) {
      const gotFood = Math.floor(dock.storedFood);
      const gotDrinks = Math.floor(dock.storedDrinks);
      const gotSup = Math.floor(dock.storedSupplies);
      const gotWeap = dock.droppedWeapons;
      if (gotFood > 0 || gotDrinks > 0 || gotSup > 0 || gotWeap > 0) {
        p.food += gotFood;
        p.drinks += gotDrinks;
        p.supplies += gotSup;
        p.weaponsBonus += gotWeap;
        dock.storedFood -= gotFood;
        dock.storedDrinks -= gotDrinks;
        dock.storedSupplies -= gotSup;
        dock.droppedWeapons = 0;
        this.events.push({ type: "coin", x: dock.dockX, z: dock.dockZ, playerId });
      }
      if (p.crew > 4 && dock.garrison < 14) {
        const send = Math.min(2, p.crew - 4);
        p.crew -= send;
        dock.garrison += send;
        this.setAlert(p, `${dock.name}: collected supplies & stationed +${send} garrison!`, "info", 2.6);
      } else {
        this.setAlert(p, `${dock.name}: +${gotFood} Food, +${gotDrinks} Rum, +${gotSup} Supplies!`, "info", 2.4);
      }
      return;
    }
    const merchant = this.nearestMerchant(p);
    if (merchant) {
      if (merchant.tradeCooldowns[playerId] > 0) {
        this.setAlert(
          p,
          `${merchant.name} is restocking \u2014 ready in ${Math.ceil(merchant.tradeCooldowns[playerId])}s`,
          "info",
          1.8
        );
        return;
      }
      const deal = this.describeMerchantTrade(p, merchant);
      deal.execute();
      merchant.tradeCooldowns[playerId] = 6.5;
      p.tradesCompleted += 1;
      const mx = (p.x + merchant.x) * 0.5;
      const mz = (p.z + merchant.z) * 0.5;
      this.events.push({ type: "trade", x: mx, z: mz, playerId, label: deal.floatLabel });
      this.setAlert(p, deal.alertText, "info", 3.4);
      return;
    }
    if (hasHumanRival && dist2D(p.x, p.z, rival.x, rival.z) <= TRADE_RANGE) {
      if (p.tradeCooldown > 0) {
        this.setAlert(p, `Trade ready in ${Math.ceil(p.tradeCooldown)}s...`, "info", 1.6);
        return;
      }
      const deal = this.describeRivalTrade(p, rival);
      deal.execute();
      p.tradeCooldown = 8;
      rival.tradeCooldown = 8;
      p.tradesCompleted += 1;
      rival.tradesCompleted += 1;
      const mx = (p.x + rival.x) * 0.5;
      const mz = (p.z + rival.z) * 0.5;
      this.events.push({ type: "trade", x: mx, z: mz, playerId: p.id, label: deal.initFloat });
      this.events.push({ type: "trade", x: rival.x, z: rival.z, playerId: rival.id, label: deal.partnerFloat });
      this.setAlert(p, deal.initAlert, "info", 3.4);
      this.setAlert(rival, deal.partnerAlert, "info", 3.4);
      return;
    }
    const nearAI = this.nearestAI(p.x, p.z, TRADE_RANGE);
    if (nearAI) {
      if (p.tradeCooldown > 0) {
        this.setAlert(p, `Trade ready in ${Math.ceil(p.tradeCooldown)}s...`, "info", 1.6);
        return;
      }
      p.gold += 20;
      p.supplies += 12;
      p.satisfaction = clamp(p.satisfaction + 10, 0, 100);
      nearAI.gold += 20;
      nearAI.supplies += 12;
      p.tradeCooldown = 8;
      nearAI.tradeCooldown = 8;
      p.tradesCompleted += 1;
      const mx = (p.x + nearAI.x) * 0.5;
      const mz = (p.z + nearAI.z) * 0.5;
      this.events.push({ type: "trade", x: mx, z: mz, playerId: p.id, label: "+20 Gold, +12 Supplies" });
      this.setAlert(p, `Peaceful trade with ${nearAI.name}! +20 Gold, +12 Supplies, +10% Mood`, "info", 3.2);
      return;
    }
    this.setAlert(p, "Sail near a friendly dock, Treasure Island, Merchant, or Ship to trade or collect.", "info", 2.2);
  }
  describeMerchantTrade(p, m) {
    if (m.offerType === "provisions") {
      if (p.gold >= 30) {
        return {
          prompt: "Buy +12 Food & +10 Rum (30 Gold)",
          floatLabel: "+12 Food, +10 Rum",
          alertText: `Traded with ${m.name}: -30 Gold for +12 Food & +10 Rum!`,
          execute: () => {
            p.gold -= 30;
            p.food += 12;
            p.drinks += 10;
            p.satisfaction = clamp(p.satisfaction + 6, 0, 100);
          }
        };
      }
      if (p.supplies >= 15) {
        return {
          prompt: "Sell 15 Supplies for +40 Gold",
          floatLabel: "+40 Gold",
          alertText: `Sold 15 Supplies to ${m.name} for +40 Gold!`,
          execute: () => {
            p.supplies -= 15;
            p.gold += 40;
          }
        };
      }
      return {
        prompt: "Merchant Aid (+5 Food, +4 Rum, +15 Gold)",
        floatLabel: "+15 Gold, +5 Food",
        alertText: `${m.name} shared emergency rations: +5 Food, +4 Rum, +15 Gold!`,
        execute: () => {
          p.food += 5;
          p.drinks += 4;
          p.gold += 15;
        }
      };
    }
    if (m.offerType === "shipwright") {
      if (p.gold >= 35) {
        return {
          prompt: "Buy +25 Supplies & +25 Hull (35 Gold)",
          floatLabel: "+25 Supplies, +25 Hull",
          alertText: `Traded with ${m.name}: -35 Gold for +25 Supplies & +25 Hull!`,
          execute: () => {
            p.gold -= 35;
            p.supplies += 25;
            p.hp = Math.min(p.maxHp, p.hp + 25);
          }
        };
      }
      if (p.food >= 15) {
        return {
          prompt: "Sell 15 Food for +35 Gold",
          floatLabel: "+35 Gold",
          alertText: `Sold 15 Food to ${m.name} for +35 Gold!`,
          execute: () => {
            p.food -= 15;
            p.gold += 35;
          }
        };
      }
      return {
        prompt: "Shipwright Aid (+15 Supplies, +15 Hull, +20 Gold)",
        floatLabel: "+15 Supplies, +20 Gold",
        alertText: `${m.name} patched your hull: +15 Supplies, +15 Hull, +20 Gold!`,
        execute: () => {
          p.supplies += 15;
          p.hp = Math.min(p.maxHp, p.hp + 15);
          p.gold += 20;
        }
      };
    }
    if (m.offerType === "rum_cargo") {
      if (p.gold >= 30) {
        return {
          prompt: "Buy +12 Rum & +15% Mood (30 Gold)",
          floatLabel: "+12 Rum, +15% Mood",
          alertText: `Traded with ${m.name}: -30 Gold for +12 Rum & +15% Mood!`,
          execute: () => {
            p.gold -= 30;
            p.drinks += 12;
            p.satisfaction = clamp(p.satisfaction + 15, 0, 100);
          }
        };
      }
      if (p.food >= 15) {
        return {
          prompt: "Sell 15 Food for +35 Gold",
          floatLabel: "+35 Gold",
          alertText: `Sold 15 Food to ${m.name} for +35 Gold!`,
          execute: () => {
            p.food -= 15;
            p.gold += 35;
          }
        };
      }
      return {
        prompt: "Merchant Cheer (+6 Rum, +10% Mood, +15 Gold)",
        floatLabel: "+6 Rum, +15 Gold",
        alertText: `${m.name} gifted small casks: +6 Rum, +10% Mood, +15 Gold!`,
        execute: () => {
          p.drinks += 6;
          p.satisfaction = clamp(p.satisfaction + 10, 0, 100);
          p.gold += 15;
        }
      };
    }
    const maxRes = Math.max(p.food, p.drinks, p.supplies);
    if (maxRes >= 15) {
      if (p.food >= p.drinks && p.food >= p.supplies) {
        return {
          prompt: "Sell 15 Food for +45 Gold",
          floatLabel: "+45 Gold",
          alertText: `Sold 15 Food to ${m.name} for +45 Gold & +8% Mood!`,
          execute: () => {
            p.food -= 15;
            p.gold += 45;
            p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
          }
        };
      }
      if (p.drinks >= p.supplies) {
        return {
          prompt: "Sell 15 Rum for +45 Gold",
          floatLabel: "+45 Gold",
          alertText: `Sold 15 Rum to ${m.name} for +45 Gold & +8% Mood!`,
          execute: () => {
            p.drinks -= 15;
            p.gold += 45;
            p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
          }
        };
      }
      return {
        prompt: "Sell 15 Supplies for +45 Gold",
        floatLabel: "+45 Gold",
        alertText: `Sold 15 Supplies to ${m.name} for +45 Gold & +8% Mood!`,
        execute: () => {
          p.supplies -= 15;
          p.gold += 45;
          p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
        }
      };
    }
    return {
      prompt: "Trade Charter (+5 Food, +4 Rum, +20 Gold)",
      floatLabel: "+20 Gold, +5 Food",
      alertText: `Signed trade charter with ${m.name}: +5 Food, +4 Rum, +20 Gold!`,
      execute: () => {
        p.food += 5;
        p.drinks += 4;
        p.gold += 20;
      }
    };
  }
  describeRivalTrade(initiator, partner) {
    if (initiator.food >= 12 && partner.drinks >= 10 && initiator.food >= partner.food + 6) {
      return {
        prompt: "Trade (10 Food <-> 10 Rum, +20 Gold)",
        initFloat: "+10 Rum, +20 Gold",
        partnerFloat: "+10 Food, +20 Gold",
        initAlert: `Peaceful trade with ${partner.name}! Swapped 10 Food for 10 Rum (+20 Gold, +12% Mood)`,
        partnerAlert: `Peaceful trade with ${initiator.name}! Swapped 10 Rum for 10 Food (+20 Gold, +12% Mood)`,
        execute: () => {
          initiator.food -= 10;
          partner.food += 10;
          partner.drinks -= 10;
          initiator.drinks += 10;
          initiator.gold += 20;
          partner.gold += 20;
          initiator.supplies += 10;
          partner.supplies += 10;
          initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
          partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
        }
      };
    }
    if (initiator.drinks >= 10 && partner.food >= 12 && initiator.drinks >= partner.drinks + 6) {
      return {
        prompt: "Trade (10 Rum <-> 10 Food, +20 Gold)",
        initFloat: "+10 Food, +20 Gold",
        partnerFloat: "+10 Rum, +20 Gold",
        initAlert: `Peaceful trade with ${partner.name}! Swapped 10 Rum for 10 Food (+20 Gold, +12% Mood)`,
        partnerAlert: `Peaceful trade with ${initiator.name}! Swapped 10 Food for 10 Rum (+20 Gold, +12% Mood)`,
        execute: () => {
          initiator.drinks -= 10;
          partner.drinks += 10;
          partner.food -= 10;
          initiator.food += 10;
          initiator.gold += 20;
          partner.gold += 20;
          initiator.supplies += 10;
          partner.supplies += 10;
          initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
          partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
        }
      };
    }
    if (initiator.supplies >= 15 && partner.gold >= 30 && initiator.supplies >= partner.supplies + 8) {
      return {
        prompt: "Trade (12 Supplies <-> 30 Gold, +8 Food)",
        initFloat: "+30 Gold, +8 Food",
        partnerFloat: "+12 Supplies, +8 Food",
        initAlert: `Peaceful trade with ${partner.name}! Sold 12 Supplies for +30 Gold (+8 Food, +12% Mood)`,
        partnerAlert: `Peaceful trade with ${initiator.name}! Bought 12 Supplies for 30 Gold (+8 Food, +12% Mood)`,
        execute: () => {
          initiator.supplies -= 12;
          partner.supplies += 12;
          partner.gold -= 30;
          initiator.gold += 30;
          initiator.food += 8;
          partner.food += 8;
          initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
          partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
        }
      };
    }
    if (partner.supplies >= 15 && initiator.gold >= 30 && partner.supplies >= initiator.supplies + 8) {
      return {
        prompt: "Trade (30 Gold <-> 12 Supplies, +8 Food)",
        initFloat: "+12 Supplies, +8 Food",
        partnerFloat: "+30 Gold, +8 Food",
        initAlert: `Peaceful trade with ${partner.name}! Bought 12 Supplies for 30 Gold (+8 Food, +12% Mood)`,
        partnerAlert: `Peaceful trade with ${initiator.name}! Sold 12 Supplies for +30 Gold (+8 Food, +12% Mood)`,
        execute: () => {
          initiator.gold -= 30;
          partner.gold += 30;
          partner.supplies -= 12;
          initiator.supplies += 12;
          initiator.food += 8;
          partner.food += 8;
          initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
          partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
        }
      };
    }
    return {
      prompt: "Peaceful Trade Pact (+25 Gold, +15 Supplies)",
      initFloat: "+25 Gold, +15 Supplies",
      partnerFloat: "+25 Gold, +15 Supplies",
      initAlert: `Peaceful Trade Pact with ${partner.name}! +25 Gold, +15 Supplies, +12% Mood`,
      partnerAlert: `Peaceful Trade Pact with ${initiator.name}! +25 Gold, +15 Supplies, +12% Mood`,
      execute: () => {
        initiator.gold += 25;
        partner.gold += 25;
        initiator.supplies += 15;
        partner.supplies += 15;
        initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
        partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
      }
    };
  }
  triggerSecondary(playerId) {
    if (this.screen !== "playing") return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const tcKey = playerId === 0 ? "T" : "P";
    if (p.activeRaidIslandId !== null) {
      const isl = this.islands[p.activeRaidIslandId];
      if (isl && isl.underRaidBy === playerId) {
        isl.underRaidBy = null;
        isl.raidProgress = 0;
      }
      p.activeRaidIslandId = null;
      p.x += Math.cos(isl.dockAngle) * 5;
      p.z += Math.sin(isl.dockAngle) * 5;
      this.setAlert(p, "Successfully retreated from the raid!", "info", 2.6);
      if (isl && (isl.owner === 0 || isl.owner === 1) && isl.owner !== playerId) {
        this.setAlert(this.players[isl.owner], `Raiders retreated from ${isl.name}!`, "info", 2.6);
      }
      return;
    }
    const dock = this.nearestDock(p);
    if (dock && dock.owner === playerId) {
      if (p.speedLevel >= 4) {
        this.setAlert(p, "Ship speed is already at max level (Lv.4)!", "info", 2.2);
        return;
      }
      const cost = UPGRADE_BASE_COST * p.speedLevel;
      if (p.supplies < cost) {
        this.setAlert(p, `Speed upgrade requires ${cost} Supplies!`, "danger", 2.4);
        return;
      }
      p.supplies -= cost;
      p.speedLevel += 1;
      p.maxHp += 15;
      p.hp = Math.min(p.maxHp, p.hp + 20);
      this.events.push({ type: "coin", x: p.x, z: p.z, playerId });
      this.setAlert(p, `Ship speed upgraded to Level ${p.speedLevel}!`, "info", 2.8);
      return;
    }
    const merchant = this.nearestMerchant(p);
    const rival = this.players[playerId === 0 ? 1 : 0];
    const nearAI = this.nearestAI(p.x, p.z, TRADE_RANGE);
    if (merchant || nearAI || this.playerCount === 2 && dist2D(p.x, p.z, rival.x, rival.z) <= TRADE_RANGE) {
      this.setAlert(p, `Press [${tcKey}] to trade peacefully!`, "info", 2);
      return;
    }
    this.setAlert(p, `Dock at a friendly island to upgrade speed, or press [${tcKey}] to trade/collect.`, "info", 2.2);
  }
  fireBroadsideAtTarget(p, tx, tz, onHit) {
    p.cannonCooldown = PLAYER_CANNON_COOLDOWN;
    p.cannonCooldownMax = PLAYER_CANNON_COOLDOWN;
    p.energy = clamp(p.energy - 3.5, 0, 100);
    p.shake = Math.max(p.shake, 0.45);
    this.events.push({ type: "cannon", x: p.x, z: p.z, tx, tz, playerId: p.id });
    onHit();
  }
  resolveBoarding(attacker, defender) {
    attacker.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    defender.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    const atkPower = this.getPlayerCombatPower(attacker);
    const defPower = this.getPlayerCombatPower(defender);
    attacker.energy = clamp(attacker.energy - 10, 0, 100);
    defender.energy = clamp(defender.energy - 8, 0, 100);
    attacker.shake = 0.85;
    defender.shake = 0.85;
    this.events.push({ type: "brawl", x: (attacker.x + defender.x) * 0.5, z: (attacker.z + defender.z) * 0.5 });
    if (atkPower >= defPower) {
      const captured = Math.min(4, Math.max(1, Math.ceil(defender.crew * 0.3)));
      defender.crew = Math.max(0, defender.crew - captured);
      attacker.crew += captured;
      attacker.prisonersCaptured += captured;
      const lootFood = Math.min(12, Math.floor(defender.food * 0.35));
      const lootDrinks = Math.min(10, Math.floor(defender.drinks * 0.35));
      defender.food -= lootFood;
      defender.drinks -= lootDrinks;
      attacker.food += lootFood;
      attacker.drinks += lootDrinks;
      this.events.push({ type: "coin", x: attacker.x, z: attacker.z, playerId: attacker.id });
      this.setAlert(attacker, `Boarding victory! +${captured} prisoners recruited, +${lootFood} Food!`, "info", 3.2);
      this.setAlert(defender, `Lost boarding action! -${captured} crew captured!`, "danger", 3.2);
      if (defender.crew <= 0) {
        this.handleTotalCrewLoss(defender);
      }
    } else {
      const captured = Math.min(4, Math.max(1, Math.ceil(attacker.crew * 0.3)));
      attacker.crew = Math.max(0, attacker.crew - captured);
      defender.crew += captured;
      defender.prisonersCaptured += captured;
      const lootFood = Math.min(10, Math.floor(attacker.food * 0.25));
      attacker.food -= lootFood;
      defender.food += lootFood;
      this.events.push({ type: "coin", x: defender.x, z: defender.z, playerId: defender.id });
      this.setAlert(defender, `Repelled boarding action! +${captured} prisoners recruited!`, "info", 3.2);
      this.setAlert(attacker, `Boarding failed! -${captured} crew captured!`, "danger", 3.2);
      if (attacker.crew <= 0) {
        this.handleTotalCrewLoss(attacker);
      }
    }
  }
  spawnSinkingShip(ownerId, x, z, yaw, scale = 1.3) {
    this.sinkingShips.push({
      id: this.nextSinkId++,
      ownerId,
      x,
      z,
      yaw,
      elapsed: 0,
      duration: SINK_ANIM_DURATION,
      rollDir: this.nextSinkId % 2 === 0 ? 1 : -1,
      scale,
      splashTimer: 0.12
    });
    this.events.push({ type: "splash", x, z });
  }
  dismissOwnerEscorts(ownerId) {
    let removedAny = false;
    for (let i = this.escorts.length - 1; i >= 0; i--) {
      const esc = this.escorts[i];
      if (esc.ownerId === ownerId) {
        this.spawnSinkingShip(esc.ownerId, esc.x, esc.z, esc.yaw, 1.08);
        this.escorts.splice(i, 1);
        removedAny = true;
      }
    }
    if (removedAny && (ownerId === 0 || ownerId === 1)) {
      this.events.push({ type: "splash", x: this.players[ownerId].x, z: this.players[ownerId].z, playerId: ownerId });
    }
  }
  getCaptainCrewCount(ownerId) {
    if (ownerId === 0 || ownerId === 1) return this.players[ownerId].crew;
    const ai = this.aiCaptains[ownerId - 2];
    return ai ? ai.crew : 0;
  }
  startPlayerSinking(victim, respawnX, respawnZ, pendingHp, pendingCrew, resetStats) {
    if (victim.sinking) return;
    this.clearLockOnTarget(victim.id);
    victim.lockedTargetOwnerId = null;
    if (victim.activeRaidIslandId !== null) {
      const r = this.islands[victim.activeRaidIslandId];
      if (r && r.underRaidBy === victim.id) {
        r.underRaidBy = null;
        r.raidProgress = 0;
      }
      victim.activeRaidIslandId = null;
    }
    this.dismissOwnerEscorts(victim.id);
    victim.speed = 0;
    victim.turnVel = 0;
    victim.repairing = false;
    victim.brawlIncapacitated = 0;
    victim.hp = 0;
    victim.shake = Math.max(victim.shake, 0.9);
    victim.sinking = {
      elapsed: 0,
      duration: SINK_ANIM_DURATION,
      rollDir: victim.id === 0 ? 1 : -1,
      splashTimer: 0.14,
      respawnX,
      respawnZ,
      pendingHp,
      pendingCrew,
      resetStats
    };
    this.events.push({ type: "splash", x: victim.x, z: victim.z, playerId: victim.id });
  }
  updateSinkingShips(dt) {
    for (let i = this.sinkingShips.length - 1; i >= 0; i--) {
      const s = this.sinkingShips[i];
      s.elapsed += dt;
      s.splashTimer -= dt;
      if (s.splashTimer <= 0 && s.elapsed < s.duration * 0.9) {
        s.splashTimer = 0.28;
        this.events.push({ type: "splash", x: s.x, z: s.z });
      }
      if (s.elapsed >= s.duration) {
        this.sinkingShips.splice(i, 1);
      }
    }
  }
  handleShipSunk(victim, attacker) {
    if (victim.sinking) return;
    const captured = Math.min(2, Math.max(0, victim.crew - 2));
    const remainingCrew = Math.max(2, victim.crew - captured);
    attacker.crew += captured;
    attacker.prisonersCaptured += captured;
    attacker.supplies += 20;
    const respawn = this.findRespawnLocation(
      victim.id,
      victim.x,
      victim.z,
      PLAYER_START_X[victim.id],
      victim.id === 0 ? 4 : -4
    );
    this.startPlayerSinking(
      victim,
      respawn.x,
      respawn.z,
      Math.floor(victim.maxHp * 0.65),
      remainingCrew,
      false
    );
    this.setAlert(
      victim,
      respawn.islandName ? `Your ship is sinking! Regrouping at ${respawn.islandName}...` : "Your ship is sinking! Returning to home waters...",
      "danger",
      3.5
    );
    this.setAlert(attacker, `Rival ship sunk! +${captured} prisoners, +20 Supplies`, "info", 3.5);
  }
  handleTotalCrewLoss(victim) {
    if (victim.sinking) return;
    const respawn = this.findRespawnLocation(
      victim.id,
      victim.x,
      victim.z,
      PLAYER_START_X[victim.id],
      victim.id === 0 ? 6 : -6
    );
    this.startPlayerSinking(victim, respawn.x, respawn.z, 70, 4, true);
    const other = this.players[victim.id === 0 ? 1 : 0];
    this.setAlert(
      victim,
      respawn.islandName ? `Ship crew defeated \u2014 sinking! Regrouping at ${respawn.islandName} with an emergency crew.` : "Ship crew defeated \u2014 sinking! Returning with a small emergency crew.",
      "danger",
      4.4
    );
    if (this.playerCount === 2) {
      this.setAlert(
        other,
        `${victim.name}'s ship is going down! Their islands remain defended until raided.`,
        "info",
        3.8
      );
    }
    this.events.push({ type: "alert", x: victim.x, z: victim.z, playerId: victim.id });
    this.checkWinCondition();
  }
  nearestAI(x, z, maxRange, excludeOwnerId = -99) {
    let best = null;
    let bestD = maxRange;
    for (const ai of this.aiCaptains) {
      if (ai.respawnTimer > 0 || ai.ownerId === excludeOwnerId) continue;
      const d = dist2D(x, z, ai.x, ai.z);
      if (d <= bestD) {
        bestD = d;
        best = ai;
      }
    }
    return best;
  }
  captureShipForOwner(captorOwnerId, victimName, x, z, yaw, captorSpeed, waveHeave, wavePitch, waveRoll, captorPlayerId) {
    if (this.getCaptainCrewCount(captorOwnerId) < ESCORT_CREW_THRESHOLD) return false;
    const existing = this.getEscortsByOwner(captorOwnerId);
    if (existing.length >= MAX_ESCORT_SHIPS) return false;
    const usedSlots = new Set(existing.map((e) => e.formationSlot));
    let slot = 0;
    while (usedSlots.has(slot) && slot < MAX_ESCORT_SHIPS) slot++;
    const shortName = victimName.replace(/^(Capt\.|Captain)\s*/i, "");
    this.escorts.push({
      id: this.nextEscortId++,
      ownerId: captorOwnerId,
      name: `Escort ${shortName}`,
      x,
      z,
      yaw,
      speed: captorSpeed * 0.8,
      hp: 75,
      maxHp: 75,
      crew: 4,
      cannonCooldown: 1.5,
      formationSlot: slot,
      waveHeave,
      wavePitch,
      waveRoll
    });
    this.events.push({
      type: "capture",
      x,
      z,
      owner: captorOwnerId,
      playerId: captorPlayerId,
      label: captorPlayerId !== void 0 ? `Escort Claimed! (${shortName})` : void 0
    });
    return true;
  }
  captureEnemyShip(captor, ai) {
    return this.captureShipForOwner(
      captor.id,
      ai.name,
      ai.x,
      ai.z,
      ai.yaw,
      captor.speed,
      ai.waveHeave,
      ai.wavePitch,
      ai.waveRoll,
      captor.id
    );
  }
  capturePlayerShipForAI(ai, victim) {
    if (ai.crew < ESCORT_CREW_THRESHOLD) return false;
    const aiEscorts = this.getEscortsByOwner(ai.ownerId);
    if (aiEscorts.length >= MAX_ESCORT_SHIPS) return false;
    return this.captureShipForOwner(
      ai.ownerId,
      victim.name,
      victim.x,
      victim.z,
      victim.yaw,
      ai.speed,
      victim.waveHeave,
      victim.wavePitch,
      victim.waveRoll
    );
  }
  clearLockOnTarget(ownerId) {
    for (let i = 0; i < this.playerCount; i++) {
      if (this.players[i].lockedTargetOwnerId === ownerId) {
        this.players[i].lockedTargetOwnerId = null;
      }
    }
  }
  resolvePlayerVsAIBoarding(p, ai) {
    if (p.sinking) return;
    p.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    ai.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    const pPower = this.getPlayerCombatPower(p);
    const aiPower = this.getAICombatPower(ai);
    p.energy = clamp(p.energy - 9, 0, 100);
    ai.energy = clamp(ai.energy - 9, 0, 100);
    p.shake = 0.8;
    this.events.push({ type: "brawl", x: (p.x + ai.x) * 0.5, z: (p.z + ai.z) * 0.5 });
    if (pPower >= aiPower) {
      const captured = Math.min(4, Math.max(1, Math.ceil(ai.crew * 0.35)));
      ai.crew = Math.max(0, ai.crew - captured);
      ai.hp = Math.max(0, ai.hp - 22);
      p.crew += captured;
      p.prisonersCaptured += captured;
      p.gold += 30;
      p.supplies += 15;
      this.events.push({ type: "coin", x: p.x, z: p.z, playerId: p.id });
      if (ai.crew <= 2 || ai.hp <= ai.maxHp * 0.45) {
        const tookShip = this.captureEnemyShip(p, ai);
        this.handleAITotalCrewLoss(ai, tookShip);
        if (tookShip) {
          this.setAlert(
            p,
            `Claimed ${ai.name}'s ship as your Escort (+${captured} crew, +30 Gold)!`,
            "info",
            4
          );
        } else if (this.getPlayerEscorts(p.id).length >= MAX_ESCORT_SHIPS) {
          this.setAlert(
            p,
            `Sunk ${ai.name}! Escort slot full (1/1) \u2014 +${captured} crew, +30 Gold!`,
            "info",
            3.4
          );
        } else {
          this.setAlert(
            p,
            `Sunk ${ai.name}! +${captured} crew, +30 Gold (Need ${ESCORT_CREW_THRESHOLD}+ crew to claim an escort)`,
            "info",
            3.6
          );
        }
      } else {
        this.setAlert(p, `Boarded ${ai.name}! +${captured} prisoners joined your crew, +30 Gold!`, "info", 3.2);
      }
    } else {
      const captured = Math.min(4, Math.max(1, Math.ceil(p.crew * 0.28)));
      p.crew = Math.max(0, p.crew - captured);
      p.hp = Math.max(0, p.hp - 18);
      ai.crew = Math.min(ai.maxCrew, ai.crew + captured);
      ai.gold += 20;
      let tookShip = false;
      if (p.crew <= 0 || p.hp <= 0) {
        tookShip = this.capturePlayerShipForAI(ai, p);
      }
      this.setAlert(
        p,
        tookShip ? `${ai.name} won the boarding and claimed an escort! (-${captured} crew)` : `${ai.name} won the boarding! -${captured} crew captured!`,
        "danger",
        3.6
      );
      if (p.crew <= 0 || p.hp <= 0) {
        this.handleTotalCrewLoss(p);
      }
    }
  }
  resolveAIVsAIBoarding(attacker, defender) {
    attacker.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    defender.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    const atkPower = this.getAICombatPower(attacker);
    const defPower = this.getAICombatPower(defender);
    attacker.energy = clamp(attacker.energy - 8, 0, 100);
    defender.energy = clamp(defender.energy - 8, 0, 100);
    this.events.push({ type: "brawl", x: (attacker.x + defender.x) * 0.5, z: (attacker.z + defender.z) * 0.5 });
    if (atkPower >= defPower) {
      const captured = Math.min(4, Math.max(1, Math.ceil(defender.crew * 0.3)));
      defender.crew = Math.max(0, defender.crew - captured);
      defender.hp = Math.max(0, defender.hp - 22);
      attacker.crew = Math.min(attacker.maxCrew, attacker.crew + captured);
      attacker.gold += 25;
      attacker.supplies += 10;
      this.events.push({ type: "coin", x: attacker.x, z: attacker.z });
      if (defender.crew <= 2 || defender.hp <= defender.maxHp * 0.45) {
        const tookShip = this.captureShipForOwner(
          attacker.ownerId,
          defender.name,
          defender.x,
          defender.z,
          defender.yaw,
          attacker.speed,
          defender.waveHeave,
          defender.wavePitch,
          defender.waveRoll
        );
        this.handleAITotalCrewLoss(defender, tookShip);
      }
    } else {
      const captured = Math.min(4, Math.max(1, Math.ceil(attacker.crew * 0.3)));
      attacker.crew = Math.max(0, attacker.crew - captured);
      attacker.hp = Math.max(0, attacker.hp - 22);
      defender.crew = Math.min(defender.maxCrew, defender.crew + captured);
      defender.gold += 25;
      defender.supplies += 10;
      this.events.push({ type: "coin", x: defender.x, z: defender.z });
      if (attacker.crew <= 2 || attacker.hp <= attacker.maxHp * 0.45) {
        const tookShip = this.captureShipForOwner(
          defender.ownerId,
          attacker.name,
          attacker.x,
          attacker.z,
          attacker.yaw,
          defender.speed,
          attacker.waveHeave,
          attacker.wavePitch,
          attacker.waveRoll
        );
        this.handleAITotalCrewLoss(attacker, tookShip);
      }
    }
  }
  handleAISunk(ai, attacker, capturedByAI = false) {
    const captured = Math.min(3, Math.max(1, Math.ceil(ai.crew * 0.25)));
    let tookShip = capturedByAI;
    if (attacker) {
      attacker.crew += captured;
      attacker.prisonersCaptured += captured;
      attacker.gold += 45;
      attacker.supplies += 22;
      tookShip = this.captureEnemyShip(attacker, ai);
      this.events.push({ type: "coin", x: ai.x, z: ai.z, playerId: attacker.id });
      if (tookShip) {
        this.setAlert(
          attacker,
          `Claimed ${ai.name}'s ship as your Escort (+${captured} crew, +45 Gold)!`,
          "info",
          4
        );
      } else {
        this.setAlert(attacker, `Sunk ${ai.name}! +${captured} prisoners, +45 Gold, +22 Supplies!`, "info", 3.4);
      }
    }
    this.dismissOwnerEscorts(ai.ownerId);
    if (!tookShip) {
      this.spawnSinkingShip(ai.ownerId, ai.x, ai.z, ai.yaw, 1.3);
    } else {
      this.events.push({ type: "splash", x: ai.x, z: ai.z });
    }
    this.clearLockOnTarget(ai.ownerId);
    if (ai.activeRaidIslandId !== null) {
      const isl = this.islands[ai.activeRaidIslandId];
      if (isl && isl.underRaidBy === ai.ownerId) {
        isl.underRaidBy = null;
        isl.raidProgress = 0;
      }
      ai.activeRaidIslandId = null;
    }
    ai.respawnTimer = 16;
    ai.hp = 0;
    ai.speed = 0;
  }
  handleAITotalCrewLoss(ai, capturedAsEscort = false) {
    this.clearLockOnTarget(ai.ownerId);
    this.dismissOwnerEscorts(ai.ownerId);
    if (!capturedAsEscort) {
      this.spawnSinkingShip(ai.ownerId, ai.x, ai.z, ai.yaw, 1.3);
    }
    if (ai.activeRaidIslandId !== null) {
      const r = this.islands[ai.activeRaidIslandId];
      if (r && r.underRaidBy === ai.ownerId) {
        r.underRaidBy = null;
        r.raidProgress = 0;
      }
      ai.activeRaidIslandId = null;
    }
    ai.respawnTimer = 16;
    ai.hp = 0;
    ai.crew = 0;
    ai.speed = 0;
  }
  fireAIBroadsideAtOwner(ai, targetOwnerId, tx, tz) {
    ai.cannonCooldown = Math.max(3.8, 5.4 - ai.skill * 0.9);
    ai.energy = clamp(ai.energy - 2.5, 0, 100);
    this.events.push({ type: "cannon", x: ai.x, z: ai.z, tx, tz });
    const dmg = Math.round((11 + ai.weaponsBonus * 3) * (0.8 + ai.skill * 0.25));
    if (targetOwnerId === 0 || targetOwnerId === 1) {
      const tp = this.players[targetOwnerId];
      if (tp.sinking) return;
      tp.hp = Math.max(0, tp.hp - dmg);
      tp.shake = Math.max(tp.shake, 0.55);
      this.events.push({ type: "cannon_hit", x: tp.x, z: tp.z, playerId: tp.id });
      this.setAlert(tp, `${ai.name} fired broadside! (-${dmg} Hull)`, "danger", 2.2);
      if (tp.hp <= 0) {
        const tookShip = this.capturePlayerShipForAI(ai, tp);
        const respawn = this.findRespawnLocation(
          tp.id,
          tp.x,
          tp.z,
          PLAYER_START_X[tp.id],
          tp.id === 0 ? 4 : -4
        );
        this.startPlayerSinking(
          tp,
          respawn.x,
          respawn.z,
          Math.floor(tp.maxHp * 0.65),
          Math.max(2, tp.crew - 1),
          false
        );
        const captureNote = tookShip ? ` ${ai.name} claimed an escort!` : "";
        this.setAlert(
          tp,
          respawn.islandName ? `Sunk by ${ai.name}! Regrouping at ${respawn.islandName}...${captureNote}` : `Sunk by ${ai.name}! Returning to base...${captureNote}`,
          "danger",
          3.8
        );
      }
    } else {
      const otherAI = this.aiCaptains[targetOwnerId - 2];
      if (otherAI && otherAI.respawnTimer <= 0) {
        otherAI.hp = Math.max(0, otherAI.hp - dmg);
        this.events.push({ type: "cannon_hit", x: otherAI.x, z: otherAI.z });
        if (otherAI.hp <= 0) {
          const tookShip = this.captureShipForOwner(
            ai.ownerId,
            otherAI.name,
            otherAI.x,
            otherAI.z,
            otherAI.yaw,
            ai.speed,
            otherAI.waveHeave,
            otherAI.wavePitch,
            otherAI.waveRoll
          );
          this.handleAISunk(otherAI, null, tookShip);
          ai.crew = Math.min(ai.maxCrew, ai.crew + 2);
          ai.gold += 35;
          ai.supplies += 15;
        }
      }
    }
  }
  tryAIOpportunisticCombat(ai) {
    if (ai.cannonCooldown > 0 && ai.boardingCooldown > 0) return;
    const aiPower = this.getAICombatPower(ai);
    let closestOwner = -1;
    let closestDist = CANNON_RANGE;
    let closestX = 0;
    let closestZ = 0;
    let closestPower = Infinity;
    for (const other of this.aiCaptains) {
      if (other.id === ai.id || other.respawnTimer > 0) continue;
      const d = dist2D(ai.x, ai.z, other.x, other.z);
      if (d <= closestDist) {
        closestDist = d;
        closestOwner = other.ownerId;
        closestX = other.x;
        closestZ = other.z;
        closestPower = this.getAICombatPower(other);
      }
    }
    for (let pi = 0; pi < this.playerCount; pi++) {
      const p = this.players[pi];
      const d = dist2D(ai.x, ai.z, p.x, p.z);
      if (d <= closestDist) {
        closestDist = d;
        closestOwner = p.id;
        closestX = p.x;
        closestZ = p.z;
        closestPower = this.getPlayerCombatPower(p);
      }
    }
    if (closestOwner === -1) return;
    if (closestDist <= BOARDING_RANGE && ai.boardingCooldown <= 0 && aiPower >= closestPower * 0.95) {
      if (closestOwner === 0 || closestOwner === 1) {
        this.resolvePlayerVsAIBoarding(this.players[closestOwner], ai);
      } else {
        const otherAI = this.aiCaptains[closestOwner - 2];
        if (otherAI && otherAI.respawnTimer <= 0) {
          this.resolveAIVsAIBoarding(ai, otherAI);
        }
      }
    } else if (closestDist <= CANNON_RANGE && ai.cannonCooldown <= 0) {
      this.fireAIBroadsideAtOwner(ai, closestOwner, closestX, closestZ);
    }
  }
  updateAICaptain(ai, dt) {
    if (ai.respawnTimer > 0) {
      ai.respawnTimer -= dt;
      if (ai.respawnTimer <= 0) {
        ai.respawnTimer = 0;
        const respawn = this.findRespawnLocation(ai.ownerId, ai.x, ai.z, ai.homeX, ai.homeZ);
        ai.x = respawn.x;
        ai.z = respawn.z;
        ai.hp = Math.round(ai.maxHp * 0.85);
        ai.crew = ai.tier === "weak" ? 6 : ai.tier === "average" ? 9 : 12;
        ai.energy = 85;
        ai.satisfaction = 82;
        ai.targetType = "explore";
        ai.decisionTimer = 0.5;
      }
      return;
    }
    ai.cannonCooldown = Math.max(0, ai.cannonCooldown - dt);
    ai.boardingCooldown = Math.max(0, ai.boardingCooldown - dt);
    ai.tradeCooldown = Math.max(0, ai.tradeCooldown - dt);
    ai.energy = clamp(ai.energy - dt * 0.44, 20, 100);
    ai.satisfaction = clamp(ai.satisfaction - dt * 0.3, 15, 100);
    if (ai.energy < 55 && ai.food >= 10) {
      ai.food -= 10;
      ai.energy = clamp(ai.energy + 30, 0, 100);
    }
    if (ai.satisfaction < 60 && ai.drinks >= 8) {
      ai.drinks -= 8;
      ai.satisfaction = clamp(ai.satisfaction + 30, 0, 100);
    }
    if (ai.hp < ai.maxHp && ai.activeRaidIslandId === null && ai.targetType === "retreat") {
      ai.hp = Math.min(ai.maxHp, ai.hp + dt * 4.5);
    }
    const storm = this.sampleStormAt(ai.x, ai.z);
    ai.inStormIntensity = storm.intensity;
    if (storm.intensity > 0.12) {
      const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];
      ai.hp = Math.max(10, ai.hp - dt * STORM_HULL_DPS * storm.intensity * diffCfg.stormStrengthMult);
      ai.satisfaction = clamp(ai.satisfaction - dt * STORM_MOOD_DPS * storm.intensity * diffCfg.satDrainMult, 15, 100);
    }
    const wave = this.computeWaveMotion(ai.x, ai.z, ai.yaw, storm.intensity, ai.id * 1.1 + 0.5);
    ai.waveHeave = wave.heave;
    ai.wavePitch = wave.pitch;
    ai.waveRoll = wave.roll;
    if (ai.activeRaidIslandId !== null) {
      const isl = this.islands[ai.activeRaidIslandId];
      if (!isl || isl.underRaidBy !== ai.ownerId) {
        ai.activeRaidIslandId = null;
      } else {
        const aiPow = this.getAICombatPower(ai);
        const defPow = this.getIslandDefensePower(isl, ai.ownerId);
        if (ai.crew <= 3 && aiPow < defPow * 0.85) {
          isl.underRaidBy = null;
          isl.raidProgress = 0;
          ai.activeRaidIslandId = null;
          ai.x += Math.cos(isl.dockAngle) * 6;
          ai.z += Math.sin(isl.dockAngle) * 6;
          ai.targetType = "retreat";
          ai.targetX = ai.homeX;
          ai.targetZ = ai.homeZ;
          ai.decisionTimer = 2.6;
        } else {
          ai.speed = 0;
          return;
        }
      }
    }
    ai.decisionTimer -= dt;
    if (ai.decisionTimer <= 0) {
      ai.decisionTimer = clamp(2.1 - ai.skill * 0.65, 0.9, 1.9) + Math.random() * 0.5;
      this.chooseAITarget(ai);
    }
    if (ai.targetType === "ship") {
      const targetPos = this.getShipTargetInfo(ai.targetId);
      if (!targetPos || targetPos.crew <= 0) {
        ai.targetType = "explore";
        ai.decisionTimer = 0.2;
      } else {
        ai.targetX = targetPos.x;
        ai.targetZ = targetPos.z;
        const d = dist2D(ai.x, ai.z, targetPos.x, targetPos.z);
        const aiPow = this.getAICombatPower(ai);
        if (ai.hp < ai.maxHp * 0.28 || targetPos.power > aiPow * 1.38) {
          ai.targetType = "retreat";
          ai.targetX = ai.homeX;
          ai.targetZ = ai.homeZ;
        } else if (d <= BOARDING_RANGE && ai.boardingCooldown <= 0 && aiPow >= targetPos.power * 0.92) {
          if (ai.targetId === 0 || ai.targetId === 1) {
            this.resolvePlayerVsAIBoarding(this.players[ai.targetId], ai);
          } else {
            const otherAI = this.aiCaptains[ai.targetId - 2];
            if (otherAI && otherAI.respawnTimer <= 0) {
              this.resolveAIVsAIBoarding(ai, otherAI);
            }
          }
        } else if (d <= CANNON_RANGE && ai.cannonCooldown <= 0) {
          this.fireAIBroadsideAtOwner(ai, ai.targetId, targetPos.x, targetPos.z);
        }
      }
    } else if (ai.targetType === "merchant") {
      const ms = this.merchants[ai.targetId];
      if (!ms) {
        ai.targetType = "explore";
      } else {
        ai.targetX = ms.x;
        ai.targetZ = ms.z;
        if (dist2D(ai.x, ai.z, ms.x, ms.z) <= MERCHANT_TRADE_RANGE && ai.tradeCooldown <= 0) {
          ai.tradeCooldown = 14;
          ai.food += 18;
          ai.drinks += 14;
          ai.hp = Math.min(ai.maxHp, ai.hp + 20);
          ai.gold += 15;
          this.events.push({ type: "coin", x: ai.x, z: ai.z });
          ai.targetType = "explore";
          ai.decisionTimer = 0.6;
        }
      }
    } else if (ai.targetType === "island") {
      const isl = this.islands[ai.targetId];
      if (!isl) {
        ai.targetType = "explore";
      } else {
        ai.targetX = isl.dockX;
        ai.targetZ = isl.dockZ;
        if (dist2D(ai.x, ai.z, isl.dockX, isl.dockZ) <= DOCK_INTERACT_RADIUS) {
          if (isl.owner === ai.ownerId) {
            const gotFood = Math.floor(isl.storedFood);
            const gotDrinks = Math.floor(isl.storedDrinks);
            const gotSup = Math.floor(isl.storedSupplies);
            ai.food += gotFood;
            ai.drinks += gotDrinks;
            ai.supplies += gotSup;
            isl.storedFood = 0;
            isl.storedDrinks = 0;
            isl.storedSupplies = 0;
            ai.hp = Math.min(ai.maxHp, ai.hp + 22);
            if (gotFood >= 12 && gotDrinks >= 8 && ai.crew < ai.maxCrew) {
              ai.crew = Math.min(ai.maxCrew, ai.crew + 1);
            }
            if (ai.crew < 8 && isl.garrison > 3) {
              const take = Math.min(2, isl.garrison - 3);
              isl.garrison -= take;
              ai.crew = Math.min(ai.maxCrew, ai.crew + take);
            } else if (ai.crew > 8 && isl.garrison < 10) {
              ai.crew -= 2;
              isl.garrison += 2;
            }
            if (isl.underRaidBy === null) {
              ai.targetType = "explore";
              ai.decisionTimer = 0.35;
            }
          } else if (isl.owner === -1 && isl.garrison === 0) {
            if (ai.crew > 2) {
              const leave = Math.min(COLONIZE_MIN_GARRISON, Math.max(1, ai.crew - 2));
              ai.crew -= leave;
              isl.owner = ai.ownerId;
              isl.garrison = leave;
              isl.storedFood = 0;
              isl.storedDrinks = 0;
              isl.storedSupplies = 0;
              this.events.push({ type: "territory_shift", x: isl.x, z: isl.z, owner: ai.ownerId });
              this.checkWinCondition();
            }
            ai.targetType = "explore";
            ai.decisionTimer = 0.4;
          } else {
            const aiPow = this.getAICombatPower(ai);
            const defPow = this.getIslandDefensePower(isl, ai.ownerId);
            if (isl.underRaidBy === null && aiPow > defPow * 0.92 && ai.crew >= 2) {
              isl.underRaidBy = ai.ownerId;
              isl.raidProgress = 0;
              isl.raidTickTimer = 0.6;
              isl.initialDefenders = Math.max(1, isl.garrison);
              isl.raidAttackerStartCrew = ai.crew;
              ai.activeRaidIslandId = isl.id;
              ai.speed = 0;
              this.events.push({ type: "cannon", x: ai.x, z: ai.z, tx: isl.x, tz: isl.z });
              if (isl.owner === 0 || isl.owner === 1) {
                const defP = this.players[isl.owner];
                this.setAlert(defP, `ALERT! ${ai.name} is raiding ${isl.name}!`, "danger", 4.5);
                defP.shake = Math.max(defP.shake, 0.65);
                this.events.push({ type: "alert", x: isl.x, z: isl.z, playerId: isl.owner });
              }
              return;
            } else {
              ai.targetType = "explore";
              ai.decisionTimer = 0.4;
            }
          }
        }
      }
    }
    if (ai.targetType !== "ship" && ai.targetType !== "retreat" && ai.activeRaidIslandId === null) {
      this.tryAIOpportunisticCombat(ai);
    }
    const dx = ai.targetX - ai.x;
    const dz = ai.targetZ - ai.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 10 && (ai.targetType === "explore" || ai.targetType === "retreat")) {
      ai.decisionTimer = 0;
    }
    const desiredYaw = Math.atan2(-dx, -dz);
    const diff = normalizeAngle(desiredYaw - ai.yaw);
    const maxTurn = SHIP_TURN_SPEED * (0.8 + ai.skill * 0.2) * (1 - storm.intensity * 0.22);
    const targetTurn = clamp(diff * 2.2, -maxTurn, maxTurn);
    const turnLerp = Math.max(2.6, 9.5 - storm.intensity * 6);
    ai.turnVel += (targetTurn - ai.turnVel) * Math.min(1, dt * turnLerp);
    ai.yaw = normalizeAngle(ai.yaw + ai.turnVel * dt);
    const levelMult = 1 + (ai.speedLevel - 1) * 0.14;
    const baseSpd = SHIP_BASE_SPEED * (0.68 + ai.skill * 0.16) * levelMult;
    const fx = -Math.sin(ai.yaw);
    const fz = -Math.cos(ai.yaw);
    const windMag = Math.hypot(storm.windX, storm.windZ);
    const align = windMag > 0.01 ? (fx * storm.windX + fz * storm.windZ) / windMag : 0;
    const stormSpd = storm.intensity > 0.08 ? 1 + (align >= 0 ? align * STORM_TAILWIND_BONUS : align * STORM_HEADWIND_PENALTY) * storm.intensity : 1;
    const targetSpd = baseSpd * stormSpd * (Math.abs(diff) > 1.3 ? 0.55 : 1);
    ai.speed += (targetSpd - ai.speed) * Math.min(1, dt * 3.5);
    const driftX = storm.windX * 0.55 + Math.cos(this.swellAngle) * this.swellIntensity * 2;
    const driftZ = storm.windZ * 0.55 + Math.sin(this.swellAngle) * this.swellIntensity * 2;
    ai.x = clamp(ai.x + (fx * ai.speed + driftX) * dt, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14);
    ai.z = clamp(ai.z + (fz * ai.speed + driftZ) * dt, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14);
    for (const isl of this.islands) {
      const ix = ai.x - isl.x;
      const iz = ai.z - isl.z;
      const d = Math.hypot(ix, iz);
      const minD = isl.radius + 3;
      if (d < minD && d > 1e-3) {
        ai.x = isl.x + ix / d * minD;
        ai.z = isl.z + iz / d * minD;
      }
    }
    for (const ti of this.treasureIslands) {
      const ix = ai.x - ti.x;
      const iz = ai.z - ti.z;
      const d = Math.hypot(ix, iz);
      const minD = ti.radius + 2.8;
      if (d < minD && d > 1e-3) {
        ai.x = ti.x + ix / d * minD;
        ai.z = ti.z + iz / d * minD;
      }
    }
  }
  getShipTargetInfo(ownerId) {
    if (ownerId === 0 || ownerId === 1) {
      if (ownerId === 1 && this.playerCount === 1) return null;
      const p = this.players[ownerId];
      return { x: p.x, z: p.z, crew: p.crew, power: this.getPlayerCombatPower(p) };
    }
    const ai = this.aiCaptains[ownerId - 2];
    if (!ai || ai.respawnTimer > 0) return null;
    return { x: ai.x, z: ai.z, crew: ai.crew, power: this.getAICombatPower(ai) };
  }
  chooseAITarget(ai) {
    const aiPower = this.getAICombatPower(ai);
    if (ai.hp < ai.maxHp * 0.3 || ai.crew <= 3) {
      ai.targetType = "retreat";
      let bestOwned = null;
      let bestD = Infinity;
      for (const isl of this.islands) {
        if (isl.owner !== ai.ownerId) continue;
        const d = dist2D(ai.x, ai.z, isl.dockX, isl.dockZ);
        if (d < bestD) {
          bestD = d;
          bestOwned = isl;
        }
      }
      if (bestOwned) {
        ai.targetType = "island";
        ai.targetId = bestOwned.id;
        ai.targetX = bestOwned.dockX;
        ai.targetZ = bestOwned.dockZ;
      } else {
        ai.targetX = ai.homeX;
        ai.targetZ = ai.homeZ;
      }
      return;
    }
    let raidedOwned = null;
    let raidedDist = 220;
    for (const isl of this.islands) {
      if (isl.owner === ai.ownerId && isl.underRaidBy !== null) {
        const d = dist2D(ai.x, ai.z, isl.dockX, isl.dockZ);
        if (d < raidedDist) {
          raidedDist = d;
          raidedOwned = isl;
        }
      }
    }
    if (raidedOwned) {
      ai.targetType = "island";
      ai.targetId = raidedOwned.id;
      ai.targetX = raidedOwned.dockX;
      ai.targetZ = raidedOwned.dockZ;
      return;
    }
    if (ai.tradeCooldown <= 0 && (ai.hp < ai.maxHp * 0.68 || ai.food < 18 || ai.drinks < 12)) {
      let bestM = null;
      let bestMD = 115;
      for (const ms of this.merchants) {
        const d = dist2D(ai.x, ai.z, ms.x, ms.z);
        if (d < bestMD) {
          bestMD = d;
          bestM = ms;
        }
      }
      if (bestM) {
        ai.targetType = "merchant";
        ai.targetId = bestM.id;
        ai.targetX = bestM.x;
        ai.targetZ = bestM.z;
        return;
      }
    }
    const huntRange = ai.tier === "strong" ? 195 : ai.tier === "average" ? 155 : 110;
    const powerRatioNeeded = ai.tier === "strong" ? 0.9 : ai.tier === "average" ? 1 : 1.12;
    let bestShipOwner = -1;
    let bestShipScore = Infinity;
    for (let pi = 0; pi < this.playerCount; pi++) {
      const p = this.players[pi];
      const d = dist2D(ai.x, ai.z, p.x, p.z);
      const pPow = this.getPlayerCombatPower(p);
      if (d < huntRange && aiPower >= pPow * powerRatioNeeded) {
        const sc = d - (aiPower - pPow) * 5;
        if (sc < bestShipScore) {
          bestShipScore = sc;
          bestShipOwner = p.id;
        }
      }
    }
    for (const other of this.aiCaptains) {
      if (other.id === ai.id || other.respawnTimer > 0) continue;
      const d = dist2D(ai.x, ai.z, other.x, other.z);
      const oPow = this.getAICombatPower(other);
      if (d < huntRange && aiPower >= oPow * powerRatioNeeded) {
        const sc = d - (aiPower - oPow) * 5;
        if (sc < bestShipScore) {
          bestShipScore = sc;
          bestShipOwner = other.ownerId;
        }
      }
    }
    if (bestShipOwner !== -1) {
      const info = this.getShipTargetInfo(bestShipOwner);
      if (info) {
        ai.targetType = "ship";
        ai.targetId = bestShipOwner;
        ai.targetX = info.x;
        ai.targetZ = info.z;
        return;
      }
    }
    const raidRatioNeeded = ai.tier === "strong" ? 1 : ai.tier === "average" ? 1.06 : 1.15;
    let bestIsl = null;
    let bestIslScore = Infinity;
    for (const isl of this.islands) {
      if (isl.underRaidBy !== null) continue;
      const d = dist2D(ai.x, ai.z, isl.dockX, isl.dockZ);
      if (isl.owner === -1 && isl.garrison === 0 && ai.crew >= 4) {
        const sc = d * 0.8;
        if (sc < bestIslScore) {
          bestIslScore = sc;
          bestIsl = isl;
        }
      } else if (isl.owner !== ai.ownerId) {
        const defPow = this.getIslandDefensePower(isl, ai.ownerId);
        if (aiPower > defPow * raidRatioNeeded) {
          const sc = (isl.owner !== -1 ? d * 0.82 : d * 0.92) + isl.garrison * 6;
          if (sc < bestIslScore) {
            bestIslScore = sc;
            bestIsl = isl;
          }
        }
      } else if (isl.owner === ai.ownerId && (isl.storedFood + isl.storedSupplies >= 30 || ai.crew < 8 && isl.garrison > 3)) {
        const sc = d * 0.95;
        if (sc < bestIslScore) {
          bestIslScore = sc;
          bestIsl = isl;
        }
      }
    }
    if (bestIsl) {
      ai.targetType = "island";
      ai.targetId = bestIsl.id;
      ai.targetX = bestIsl.dockX;
      ai.targetZ = bestIsl.dockZ;
      return;
    }
    ai.targetType = "explore";
    ai.targetId = -1;
    ai.targetX = (Math.random() - 0.5) * (WORLD_HALF_SIZE * 1.5);
    ai.targetZ = (Math.random() - 0.5) * (WORLD_HALF_SIZE * 1.5);
  }
  updateEscorts(dt) {
    const formationOffsets = [
      { side: -8.5, back: 8.5 },
      { side: 8.5, back: 8.5 },
      { side: -13, back: 13.5 },
      { side: 13, back: 13.5 }
    ];
    const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];
    for (const esc of this.escorts) {
      if (esc.hp <= 0) continue;
      const isPlayerOwner = esc.ownerId === 0 || esc.ownerId === 1;
      const playerOwner = isPlayerOwner ? this.players[esc.ownerId] : null;
      const aiOwner = !isPlayerOwner ? this.aiCaptains[esc.ownerId - 2] : null;
      if (!playerOwner && !aiOwner) continue;
      const ownerActive = playerOwner !== null || aiOwner !== null && aiOwner.respawnTimer <= 0;
      esc.cannonCooldown = Math.max(0, esc.cannonCooldown - dt);
      const storm = this.sampleStormAt(esc.x, esc.z);
      if (storm.intensity > 0.12) {
        esc.hp = Math.max(12, esc.hp - dt * STORM_HULL_DPS * 0.7 * storm.intensity * diffCfg.stormStrengthMult);
      } else if (esc.hp < esc.maxHp) {
        esc.hp = Math.min(esc.maxHp, esc.hp + dt * 1.2);
      }
      const wave = this.computeWaveMotion(esc.x, esc.z, esc.yaw, storm.intensity, esc.id * 1.3 + 2);
      esc.waveHeave = wave.heave;
      esc.wavePitch = wave.pitch;
      esc.waveRoll = wave.roll;
      if (ownerActive) {
        const ownerX = playerOwner ? playerOwner.x : aiOwner.x;
        const ownerZ = playerOwner ? playerOwner.z : aiOwner.z;
        const ownerYaw = playerOwner ? playerOwner.yaw : aiOwner.yaw;
        const ownerSpeed = playerOwner ? playerOwner.speed : aiOwner.speed;
        const slot = formationOffsets[esc.formationSlot % formationOffsets.length];
        const fx = -Math.sin(ownerYaw);
        const fz = -Math.cos(ownerYaw);
        const rx = Math.cos(ownerYaw);
        const rz = -Math.sin(ownerYaw);
        const goalX = clamp(
          ownerX - fx * slot.back + rx * slot.side,
          -WORLD_HALF_SIZE + 14,
          WORLD_HALF_SIZE - 14
        );
        const goalZ = clamp(
          ownerZ - fz * slot.back + rz * slot.side,
          -WORLD_HALF_SIZE + 14,
          WORLD_HALF_SIZE - 14
        );
        const dx = goalX - esc.x;
        const dz = goalZ - esc.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 2.2) {
          const desiredYaw = Math.atan2(-dx, -dz);
          const diff = normalizeAngle(desiredYaw - esc.yaw);
          esc.yaw = normalizeAngle(esc.yaw + clamp(diff * 3, -SHIP_TURN_SPEED * 1.25, SHIP_TURN_SPEED * 1.25) * dt);
          const maxCatchup = Math.max(SHIP_BASE_SPEED * 1.15, Math.abs(ownerSpeed) * 1.18 + 3.5);
          const targetSpd = dist > 14 ? maxCatchup : Math.min(maxCatchup, dist * 1.15 + Math.abs(ownerSpeed) * 0.55);
          esc.speed += (targetSpd - esc.speed) * Math.min(1, dt * 4.5);
        } else {
          const diff = normalizeAngle(ownerYaw - esc.yaw);
          esc.yaw = normalizeAngle(esc.yaw + clamp(diff * 2.5, -SHIP_TURN_SPEED, SHIP_TURN_SPEED) * dt);
          esc.speed += (Math.max(0, ownerSpeed * 0.9) - esc.speed) * Math.min(1, dt * 4);
        }
        const efx = -Math.sin(esc.yaw);
        const efz = -Math.cos(esc.yaw);
        esc.x = clamp(esc.x + efx * esc.speed * dt, -WORLD_HALF_SIZE + 12, WORLD_HALF_SIZE - 12);
        esc.z = clamp(esc.z + efz * esc.speed * dt, -WORLD_HALF_SIZE + 12, WORLD_HALF_SIZE - 12);
        const dOwn = dist2D(esc.x, esc.z, ownerX, ownerZ);
        if (dOwn < 6.4 && dOwn > 1e-3) {
          const push = (6.4 - dOwn) * 0.7;
          esc.x += (esc.x - ownerX) / dOwn * push;
          esc.z += (esc.z - ownerZ) / dOwn * push;
        }
      } else {
        esc.speed += (0 - esc.speed) * Math.min(1, dt * 2.5);
      }
      for (const isl of this.islands) {
        const ix = esc.x - isl.x;
        const iz = esc.z - isl.z;
        const d = Math.hypot(ix, iz);
        const minD = isl.radius + 2.8;
        if (d < minD && d > 1e-3) {
          esc.x = isl.x + ix / d * minD;
          esc.z = isl.z + iz / d * minD;
        }
      }
      for (const ti of this.treasureIslands) {
        const ix = esc.x - ti.x;
        const iz = esc.z - ti.z;
        const d = Math.hypot(ix, iz);
        const minD = ti.radius + 2.6;
        if (d < minD && d > 1e-3) {
          esc.x = ti.x + ix / d * minD;
          esc.z = ti.z + iz / d * minD;
        }
      }
      if (esc.cannonCooldown <= 0 && ownerActive) {
        const escortRange = CANNON_RANGE * 0.92;
        if (playerOwner) {
          const cannonMult = this.hasArtifact(playerOwner, "kraken_cannon") ? 1.25 : 1;
          const dmg = Math.round(9 * cannonMult);
          const locked = this.getLockedTargetInfo(playerOwner);
          if (locked && dist2D(esc.x, esc.z, locked.x, locked.z) <= escortRange) {
            esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
            this.events.push({ type: "cannon", x: esc.x, z: esc.z, tx: locked.x, tz: locked.z, playerId: playerOwner.id });
            if (locked.ownerId === 0 || locked.ownerId === 1) {
              const rival = this.players[locked.ownerId];
              rival.hp = Math.max(0, rival.hp - dmg);
              rival.shake = Math.max(rival.shake, 0.35);
              this.events.push({ type: "cannon_hit", x: rival.x, z: rival.z, playerId: rival.id });
              if (rival.hp <= 0) this.handleShipSunk(rival, playerOwner);
            } else {
              const ai = this.aiCaptains[locked.ownerId - 2];
              if (ai && ai.respawnTimer <= 0) {
                ai.hp = Math.max(0, ai.hp - dmg);
                this.events.push({ type: "cannon_hit", x: ai.x, z: ai.z, playerId: playerOwner.id });
                if (ai.hp <= 0) this.handleAISunk(ai, playerOwner);
              }
            }
            continue;
          }
          const nearAI = this.nearestAI(esc.x, esc.z, escortRange);
          if (nearAI) {
            esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
            this.events.push({ type: "cannon", x: esc.x, z: esc.z, tx: nearAI.x, tz: nearAI.z, playerId: playerOwner.id });
            nearAI.hp = Math.max(0, nearAI.hp - dmg);
            this.events.push({ type: "cannon_hit", x: nearAI.x, z: nearAI.z, playerId: playerOwner.id });
            if (nearAI.hp <= 0) this.handleAISunk(nearAI, playerOwner);
            continue;
          }
          for (const m of this.monsters) {
            if (m.hp > 0 && dist2D(esc.x, esc.z, m.x, m.z) <= escortRange) {
              esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
              this.events.push({ type: "cannon", x: esc.x, z: esc.z, tx: m.x, tz: m.z, playerId: playerOwner.id });
              m.hp -= dmg + 4;
              this.events.push({ type: "cannon_hit", x: m.x, z: m.z, playerId: playerOwner.id });
              if (m.hp <= 0) {
                m.hp = 0;
                m.respawnTimer = 28;
                playerOwner.monstersDefeated++;
                playerOwner.food += 8;
                playerOwner.supplies += 20;
                playerOwner.gold += 35;
                this.events.push({ type: "coin", x: m.x, z: m.z, playerId: playerOwner.id });
              }
              break;
            }
          }
        } else if (aiOwner) {
          const dmg = Math.round(7 + aiOwner.skill * 2.2);
          let targetOwner = -1;
          let targetX = 0;
          let targetZ = 0;
          if (aiOwner.targetType === "ship" && aiOwner.targetId !== aiOwner.ownerId) {
            const info = this.getShipTargetInfo(aiOwner.targetId);
            if (info && dist2D(esc.x, esc.z, info.x, info.z) <= escortRange) {
              targetOwner = aiOwner.targetId;
              targetX = info.x;
              targetZ = info.z;
            }
          }
          if (targetOwner === -1) {
            let bestD = escortRange;
            for (let pi = 0; pi < this.playerCount; pi++) {
              const p = this.players[pi];
              const d = dist2D(esc.x, esc.z, p.x, p.z);
              if (d <= bestD) {
                bestD = d;
                targetOwner = p.id;
                targetX = p.x;
                targetZ = p.z;
              }
            }
            const nearOtherAI = this.nearestAI(esc.x, esc.z, bestD, aiOwner.ownerId);
            if (nearOtherAI) {
              targetOwner = nearOtherAI.ownerId;
              targetX = nearOtherAI.x;
              targetZ = nearOtherAI.z;
            }
          }
          if (targetOwner !== -1) {
            esc.cannonCooldown = ESCORT_CANNON_COOLDOWN + 0.5;
            this.events.push({ type: "cannon", x: esc.x, z: esc.z, tx: targetX, tz: targetZ });
            if (targetOwner === 0 || targetOwner === 1) {
              const tp = this.players[targetOwner];
              if (tp.sinking) continue;
              tp.hp = Math.max(0, tp.hp - dmg);
              tp.shake = Math.max(tp.shake, 0.35);
              this.events.push({ type: "cannon_hit", x: tp.x, z: tp.z, playerId: tp.id });
              if (tp.hp <= 0) {
                const tookShip = this.capturePlayerShipForAI(aiOwner, tp);
                const respawn = this.findRespawnLocation(
                  tp.id,
                  tp.x,
                  tp.z,
                  PLAYER_START_X[tp.id],
                  tp.id === 0 ? 4 : -4
                );
                this.startPlayerSinking(
                  tp,
                  respawn.x,
                  respawn.z,
                  Math.floor(tp.maxHp * 0.65),
                  Math.max(2, tp.crew - 1),
                  false
                );
                const captureNote = tookShip ? ` ${aiOwner.name} claimed an escort!` : "";
                this.setAlert(
                  tp,
                  respawn.islandName ? `Sunk by ${aiOwner.name}'s escort! Regrouping at ${respawn.islandName}...${captureNote}` : `Sunk by ${aiOwner.name}'s escort! Returning to base...${captureNote}`,
                  "danger",
                  3.8
                );
              }
            } else {
              const otherAI = this.aiCaptains[targetOwner - 2];
              if (otherAI && otherAI.respawnTimer <= 0) {
                otherAI.hp = Math.max(0, otherAI.hp - dmg);
                this.events.push({ type: "cannon_hit", x: otherAI.x, z: otherAI.z });
                if (otherAI.hp <= 0) {
                  const tookShip = this.captureShipForOwner(
                    aiOwner.ownerId,
                    otherAI.name,
                    otherAI.x,
                    otherAI.z,
                    otherAI.yaw,
                    aiOwner.speed,
                    otherAI.waveHeave,
                    otherAI.wavePitch,
                    otherAI.waveRoll
                  );
                  this.handleAISunk(otherAI, null, tookShip);
                  aiOwner.crew = Math.min(aiOwner.maxCrew, aiOwner.crew + 2);
                  aiOwner.gold += 35;
                }
              }
            }
          }
        }
      }
    }
    for (let i = 0; i < this.escorts.length; i++) {
      const a = this.escorts[i];
      if (a.hp <= 0) continue;
      for (let j = i + 1; j < this.escorts.length; j++) {
        const b = this.escorts[j];
        if (b.hp <= 0) continue;
        const d = dist2D(a.x, a.z, b.x, b.z);
        if (d < 5.6 && d > 1e-3) {
          const push = (5.6 - d) * 0.5;
          const nx = (a.x - b.x) / d;
          const nz = (a.z - b.z) / d;
          a.x += nx * push;
          a.z += nz * push;
          b.x -= nx * push;
          b.z -= nz * push;
        }
      }
    }
  }
  step(dt, inputs) {
    if (this.screen !== "playing") return;
    this.elapsed += dt;
    this.timeRemaining = Math.max(0, this.timeRemaining - dt);
    if (this.timeRemaining <= 0) {
      this.finishByTimer();
      return;
    }
    this.updateStorms(dt);
    for (let i = 0; i < this.playerCount; i++) {
      const p = this.players[i];
      const inp = inputs[i];
      this.updatePlayer(p, inp, dt);
    }
    for (const ai of this.aiCaptains) {
      this.updateAICaptain(ai, dt);
    }
    this.updateEscorts(dt);
    this.updateSinkingShips(dt);
    if (this.playerCount === 2) {
      const p0 = this.players[0];
      const p1 = this.players[1];
      const dShips = dist2D(p0.x, p0.z, p1.x, p1.z);
      if (dShips < 6.4 && dShips > 1e-3) {
        const push = (6.4 - dShips) * 0.5;
        const nx = (p0.x - p1.x) / dShips;
        const nz = (p0.z - p1.z) / dShips;
        p0.x += nx * push;
        p0.z += nz * push;
        p1.x -= nx * push;
        p1.z -= nz * push;
      }
    }
    for (let a = 0; a < this.aiCaptains.length; a++) {
      const ai = this.aiCaptains[a];
      if (ai.respawnTimer > 0) continue;
      for (let pi = 0; pi < this.playerCount; pi++) {
        const p = this.players[pi];
        const d = dist2D(p.x, p.z, ai.x, ai.z);
        if (d < 6.2 && d > 1e-3) {
          const push = (6.2 - d) * 0.5;
          const nx = (p.x - ai.x) / d;
          const nz = (p.z - ai.z) / d;
          p.x += nx * push;
          p.z += nz * push;
          ai.x -= nx * push;
          ai.z -= nz * push;
        }
      }
      for (let b = a + 1; b < this.aiCaptains.length; b++) {
        const other = this.aiCaptains[b];
        if (other.respawnTimer > 0) continue;
        const d = dist2D(ai.x, ai.z, other.x, other.z);
        if (d < 6.2 && d > 1e-3) {
          const push = (6.2 - d) * 0.5;
          const nx = (ai.x - other.x) / d;
          const nz = (ai.z - other.z) / d;
          ai.x += nx * push;
          ai.z += nz * push;
          other.x -= nx * push;
          other.z -= nz * push;
        }
      }
    }
    for (const isl of this.islands) {
      this.updateIsland(isl, dt);
    }
    for (const ti of this.treasureIslands) {
      if (ti.discovered) continue;
      for (let i = 0; i < this.playerCount; i++) {
        const p = this.players[i];
        if (dist2D(p.x, p.z, ti.x, ti.z) <= TREASURE_DISCOVERY_RADIUS) {
          ti.discovered = true;
          ti.discoveredBy = p.id;
          p.shake = Math.max(p.shake, 0.32);
          this.setAlert(
            p,
            `Hidden Treasure Island Discovered! (${ti.name}) \u2014 Dock to claim treasure!`,
            "info",
            4.2
          );
          this.events.push({
            type: "treasure_discover",
            x: ti.x,
            z: ti.z,
            playerId: p.id,
            label: "Hidden Treasure Island Discovered!"
          });
          break;
        }
      }
    }
    for (const m of this.monsters) {
      this.updateMonster(m, dt);
    }
    for (const ms of this.merchants) {
      this.updateMerchant(ms, dt);
      for (let i = 0; i < this.playerCount; i++) {
        const p = this.players[i];
        const d = dist2D(p.x, p.z, ms.x, ms.z);
        if (d < 6 && d > 1e-3) {
          const push = (6 - d) * 0.6;
          p.x += (p.x - ms.x) / d * push;
          p.z += (p.z - ms.z) / d * push;
        }
      }
    }
    for (let i = 0; i < this.playerCount; i++) {
      this.updateContextPrompt(this.players[i]);
    }
  }
  updateStorms(dt) {
    const swellCycle = this.elapsed % 36 / 36;
    this.swellIntensity = swellCycle >= 0.55 && swellCycle <= 0.95 ? clamp(Math.sin((swellCycle - 0.55) / 0.4 * Math.PI) * 0.92, 0, 1) : 0;
    this.swellAngle = normalizeAngle(this.swellAngle + dt * 0.045);
    for (const s of this.storms) {
      s.orbitPhase += s.orbitSpeed * dt;
      s.x = clamp(
        s.orbitCenterX + Math.cos(s.orbitPhase) * s.orbitRadiusX,
        -WORLD_HALF_SIZE + s.radius + 10,
        WORLD_HALF_SIZE - s.radius - 10
      );
      s.z = clamp(
        s.orbitCenterZ + Math.sin(s.orbitPhase * 1.15) * s.orbitRadiusZ,
        -WORLD_HALF_SIZE + s.radius + 10,
        WORLD_HALF_SIZE - s.radius - 10
      );
      s.windAngle = normalizeAngle(s.windAngle + dt * 0.09);
      s.intensity = 0.78 + 0.22 * Math.sin(this.elapsed * 0.9 + s.id * 1.7);
      s.lightningFlash = Math.max(0, s.lightningFlash - dt * 3.8);
      s.lightningTimer -= dt;
      if (s.lightningTimer <= 0) {
        s.lightningTimer = 3.2 + (s.id * 1.37 + this.elapsed * 0.71) % 3.8;
        s.lightningFlash = 1;
        this.events.push({ type: "lightning", x: s.x, z: s.z });
      }
    }
  }
  sampleStormAt(x, z) {
    let bestIntensity = 0;
    let windX = 0;
    let windZ = 0;
    let windStrength = 0;
    let name = "";
    let flash = 0;
    for (const s of this.storms) {
      const dx = x - s.x;
      const dz = z - s.z;
      const d = Math.hypot(dx, dz);
      if (d < s.radius * 1.08) {
        const edge = 1 - clamp((d - s.radius * 0.35) / (s.radius * 0.73), 0, 1);
        const eff = edge * s.intensity;
        if (eff > bestIntensity) {
          bestIntensity = eff;
          name = s.name;
          windStrength = s.windStrength;
        }
        const swirlAng = Math.atan2(dz, dx) + Math.PI * 0.45;
        const sx = Math.cos(s.windAngle) * 0.76 + Math.cos(swirlAng) * 0.24;
        const sz = Math.sin(s.windAngle) * 0.76 + Math.sin(swirlAng) * 0.24;
        const mag = Math.hypot(sx, sz) || 1;
        windX += sx / mag * s.windStrength * eff;
        windZ += sz / mag * s.windStrength * eff;
        flash = Math.max(flash, s.lightningFlash * edge);
      }
    }
    return { intensity: clamp(bestIntensity, 0, 1), windX, windZ, windStrength, name, flash };
  }
  computeWaveMotion(x, z, yaw, stormIntensity, phaseOffset) {
    const seaRoughness = 1 + stormIntensity * 2.4 + this.swellIntensity * 1.15;
    const t = this.elapsed;
    const w1 = Math.sin(x * 0.09 + t * 1.6 + phaseOffset) * Math.cos(z * 0.08 + t * 1.25);
    const w2 = Math.sin((x - z) * 0.14 + t * 2.35 + phaseOffset) * 0.55;
    const swellWave = Math.sin(
      (x * Math.cos(this.swellAngle) + z * Math.sin(this.swellAngle)) * 0.075 + t * 2
    );
    const heave = (w1 + w2) * 0.24 * seaRoughness + swellWave * 0.32 * this.swellIntensity;
    const swellHeading = Math.cos(yaw - this.swellAngle);
    const pitch = (Math.cos(x * 0.09 + t * 2.2 + phaseOffset) * 0.045 + swellWave * 0.07 * swellHeading) * seaRoughness;
    const roll = (Math.sin(z * 0.11 + t * 2.7 + phaseOffset) * 0.075 + Math.cos(t * 3.4 + phaseOffset) * 0.05 * stormIntensity) * seaRoughness;
    return {
      heave: clamp(heave, -1.2, 1.35),
      pitch: clamp(pitch, -0.24, 0.24),
      roll: clamp(roll, -0.34, 0.34)
    };
  }
  updateMerchant(ms, dt) {
    ms.tradeCooldowns[0] = Math.max(0, ms.tradeCooldowns[0] - dt);
    ms.tradeCooldowns[1] = Math.max(0, ms.tradeCooldowns[1] - dt);
    const stormSample = this.sampleStormAt(ms.x, ms.z);
    const wave = this.computeWaveMotion(ms.x, ms.z, ms.yaw, stormSample.intensity, ms.id * 1.4);
    ms.waveHeave = wave.heave;
    ms.wavePitch = wave.pitch;
    ms.waveRoll = wave.roll;
    if (ms.dwellTimer > 0) {
      ms.dwellTimer = Math.max(0, ms.dwellTimer - dt);
      return;
    }
    const targetIslId = ms.route[ms.waypointIndex % ms.route.length];
    const targetIsl = this.islands[targetIslId];
    if (!targetIsl) return;
    const wx = clamp(
      targetIsl.x + Math.cos(targetIsl.dockAngle) * (targetIsl.radius + 17.5),
      -WORLD_HALF_SIZE + 18,
      WORLD_HALF_SIZE - 18
    );
    const wz = clamp(
      targetIsl.z + Math.sin(targetIsl.dockAngle) * (targetIsl.radius + 17.5),
      -WORLD_HALF_SIZE + 18,
      WORLD_HALF_SIZE - 18
    );
    const dx = wx - ms.x;
    const dz = wz - ms.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 6.5) {
      ms.waypointIndex = (ms.waypointIndex + 1) % ms.route.length;
      ms.dwellTimer = 3.2;
      return;
    }
    const desiredYaw = Math.atan2(-dx, -dz);
    const diff = normalizeAngle(desiredYaw - ms.yaw);
    ms.yaw = normalizeAngle(ms.yaw + clamp(diff, -2 * dt, 2 * dt));
    const fx = -Math.sin(ms.yaw);
    const fz = -Math.cos(ms.yaw);
    const stormDrag = 1 - stormSample.intensity * 0.22;
    ms.x = clamp(
      ms.x + (fx * ms.speed * stormDrag + stormSample.windX * 0.22) * dt,
      -WORLD_HALF_SIZE + 14,
      WORLD_HALF_SIZE - 14
    );
    ms.z = clamp(
      ms.z + (fz * ms.speed * stormDrag + stormSample.windZ * 0.22) * dt,
      -WORLD_HALF_SIZE + 14,
      WORLD_HALF_SIZE - 14
    );
    for (const isl of this.islands) {
      const ix = ms.x - isl.x;
      const iz = ms.z - isl.z;
      const d = Math.hypot(ix, iz);
      const minD = isl.radius + 4.5;
      if (d < minD && d > 1e-3) {
        ms.x = isl.x + ix / d * minD;
        ms.z = isl.z + iz / d * minD;
      }
    }
    for (const ti of this.treasureIslands) {
      const ix = ms.x - ti.x;
      const iz = ms.z - ti.z;
      const d = Math.hypot(ix, iz);
      const minD = ti.radius + 4.2;
      if (d < minD && d > 1e-3) {
        ms.x = ti.x + ix / d * minD;
        ms.z = ti.z + iz / d * minD;
      }
    }
  }
  updatePlayer(p, inp, dt) {
    p.cannonCooldown = Math.max(0, p.cannonCooldown - dt);
    p.boardingCooldown = Math.max(0, p.boardingCooldown - dt);
    p.tradeCooldown = Math.max(0, p.tradeCooldown - dt);
    p.stormAlertCooldown = Math.max(0, p.stormAlertCooldown - dt);
    p.shake = Math.max(0, p.shake - dt * 1.9);
    if (p.alert) {
      p.alert.timer -= dt;
      if (p.alert.timer <= 0) p.alert = null;
    }
    if (p.sinking) {
      p.sinking.elapsed += dt;
      p.sinking.splashTimer -= dt;
      if (p.sinking.splashTimer <= 0 && p.sinking.elapsed < p.sinking.duration * 0.9) {
        p.sinking.splashTimer = 0.26;
        this.events.push({ type: "splash", x: p.x, z: p.z, playerId: p.id });
      }
      if (p.sinking.elapsed >= p.sinking.duration) {
        const s = p.sinking;
        p.sinking = null;
        p.x = s.respawnX;
        p.z = s.respawnZ;
        p.hp = s.pendingHp;
        p.crew = s.pendingCrew;
        if (s.resetStats) {
          p.energy = 75;
          p.satisfaction = 70;
        }
        p.speed = 0;
        p.turnVel = 0;
        this.events.push({ type: "splash", x: p.x, z: p.z, playerId: p.id });
      }
      return;
    }
    this.validateLockOn(p);
    if (p.brawlTimer > 0) {
      p.brawlTimer -= dt;
      if (p.brawlTimer <= 0) {
        p.brawlTimer = 0;
        p.brawlIncapacitated = 0;
      }
    }
    const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];
    const isMoving = Math.abs(inp.forward) > 0.05;
    const crewScale = 1 + Math.max(0, p.crew - 10) * 0.022;
    const satDecayMult = (this.hasArtifact(p, "bottomless_rum") ? 0.5 : 1) * diffCfg.satDrainMult;
    p.energy = clamp(p.energy - dt * (isMoving ? 1.42 : 0.68) * crewScale * diffCfg.energyDrainMult, 0, 100);
    p.satisfaction = clamp(p.satisfaction - dt * 0.98 * crewScale * satDecayMult, 0, 100);
    if (p.energy <= 0.1) {
      p.satisfaction = clamp(p.satisfaction - dt * 1.8 * satDecayMult, 0, 100);
      if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.crew > 2) {
        if (Math.floor(this.elapsed) % 6 === 0) {
          p.crew = Math.max(1, p.crew - 1);
          const feedKey = p.id === 0 ? "F" : "M";
          this.setAlert(p, `Your crew is starving! Feed them ([${feedKey}])!`, "danger", 2.5);
        }
      }
    }
    if (p.satisfaction < diffCfg.brawlThreshold && p.brawlTimer <= 0 && p.crew >= 4) {
      p.brawlIncapacitated = Math.min(3, Math.max(2, Math.floor(p.crew * 0.3)));
      p.brawlTimer = 7.5;
      p.shake = Math.max(p.shake, 0.5);
      this.setAlert(
        p,
        `Crew brawl broke out! -${p.brawlIncapacitated} active sailors. Serve rum!`,
        "danger",
        4
      );
      this.events.push({ type: "brawl", x: p.x, z: p.z, playerId: p.id });
    }
    if (p.repairing) {
      if (p.hp >= p.maxHp) {
        p.hp = p.maxHp;
        p.repairing = false;
        this.setAlert(p, "Hull repairs complete!", "info", 2);
      } else {
        const repairMult = this.hasArtifact(p, "siren_hull") ? 1.5 : 1;
        p.hp = Math.min(p.maxHp, p.hp + REPAIR_HP_PER_SEC * repairMult * dt);
        p.repairTickTimer -= dt;
        if (p.repairTickTimer <= 0) {
          p.repairTickTimer = 0.85;
          this.events.push({ type: "repair", x: p.x, z: p.z, playerId: p.id });
        }
      }
    }
    const storm = this.sampleStormAt(p.x, p.z);
    const prevInStorm = p.inStormIntensity > 0.18;
    p.inStormIntensity = storm.intensity;
    p.stormName = storm.name;
    if (storm.intensity > 0.12) {
      p.hp = Math.max(5, p.hp - dt * STORM_HULL_DPS * storm.intensity * diffCfg.stormStrengthMult);
      p.satisfaction = clamp(p.satisfaction - dt * STORM_MOOD_DPS * storm.intensity * satDecayMult, 0, 100);
    }
    const fx0 = -Math.sin(p.yaw);
    const fz0 = -Math.cos(p.yaw);
    const windMag = Math.hypot(storm.windX, storm.windZ);
    p.stormWindAlign = windMag > 0.01 ? (fx0 * storm.windX + fz0 * storm.windZ) / windMag : 0;
    if (!prevInStorm && storm.intensity > 0.2 && p.stormAlertCooldown <= 0) {
      p.stormAlertCooldown = 9;
      this.setAlert(
        p,
        `Entered ${storm.name}! Storm drains hull & mood \u2014 ride the tailwind out!`,
        "danger",
        3.4
      );
    }
    const wave = this.computeWaveMotion(p.x, p.z, p.yaw, storm.intensity, p.id * 1.9);
    p.waveHeave = wave.heave;
    p.wavePitch = wave.pitch;
    p.waveRoll = wave.roll;
    if (p.activeRaidIslandId !== null) {
      p.speed = 0;
      p.turnVel = 0;
      return;
    }
    const hasSwiftWind = this.hasArtifact(p, "swift_wind");
    const energyFactor = 0.65 + 0.35 * (p.energy / 100);
    const levelMult = 1 + (p.speedLevel - 1) * 0.12;
    const artifactSpeedMult = hasSwiftWind ? 1.2 : 1;
    const repairSlow = p.repairing ? 0.72 : 1;
    let stormSpeedMult = 1;
    if (storm.intensity > 0.08) {
      if (p.stormWindAlign >= 0) {
        stormSpeedMult = 1 + p.stormWindAlign * STORM_TAILWIND_BONUS * storm.intensity;
      } else {
        stormSpeedMult = 1 + p.stormWindAlign * STORM_HEADWIND_PENALTY * storm.intensity;
      }
    }
    let boostMult = 1;
    if (inp.boost && inp.forward > 0.1) {
      boostMult = 1.32;
      const stormHeatMult = 1 + storm.intensity * 0.85;
      p.boostHeat = Math.min(4, p.boostHeat + dt * (hasSwiftWind ? 0.75 : 1) * stormHeatMult);
      p.energy = clamp(p.energy - dt * (2 + storm.intensity * 0.7), 0, 100);
      if (storm.intensity > 0.2) {
        const strainRate = STORM_BOOST_HULL_STRAIN * storm.intensity * (hasSwiftWind ? 0.55 : 1);
        p.hp = Math.max(8, p.hp - dt * strainRate);
        p.shake = Math.max(p.shake, 0.22 * storm.intensity);
        if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.stormAlertCooldown <= 5.5) {
          this.setAlert(p, "Storm waves straining hull under boost! Ease off speed!", "danger", 2.2);
        }
      }
      if (p.boostHeat > 1.25) {
        const boostDmgRate = hasSwiftWind ? 3.25 : 6.5;
        p.hp = Math.max(8, p.hp - dt * boostDmgRate);
        if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.hp < 50) {
          const repairKey = p.id === 0 ? "C" : ";";
          this.setAlert(p, `Overusing speed boost is damaging the hull! ([${repairKey}] Repair)`, "danger", 2);
        }
      }
    } else {
      p.boostHeat = Math.max(0, p.boostHeat - dt * 1.1);
    }
    const maxSpeed = SHIP_BASE_SPEED * artifactSpeedMult * levelMult * energyFactor * repairSlow * boostMult * stormSpeedMult;
    const targetSpeed = inp.forward >= 0 ? inp.forward * maxSpeed : inp.forward * maxSpeed * 0.45;
    const accelLerp = Math.max(1.8, 4.5 - storm.intensity * 2.1 - this.swellIntensity * 0.6);
    p.speed += (targetSpeed - p.speed) * Math.min(1, dt * accelLerp);
    const turnRate = SHIP_TURN_SPEED * (0.65 + 0.35 * Math.min(1, Math.abs(p.speed) / 8)) * (1 - storm.intensity * 0.22);
    const targetTurnVel = -inp.turn * turnRate;
    const turnResponsiveness = Math.max(2.4, 11 - storm.intensity * 7.6 - this.swellIntensity * 2.2);
    p.turnVel += (targetTurnVel - p.turnVel) * Math.min(1, dt * turnResponsiveness);
    const waveTorque = storm.intensity > 0.15 ? Math.sin(this.elapsed * 2.6 + p.id * 2.1) * 0.32 * storm.intensity : 0;
    p.yaw += (p.turnVel + waveTorque) * dt;
    const fx = -Math.sin(p.yaw);
    const fz = -Math.cos(p.yaw);
    const swellDriftX = Math.cos(this.swellAngle) * this.swellIntensity * 2.2;
    const swellDriftZ = Math.sin(this.swellAngle) * this.swellIntensity * 2.2;
    const driftX = storm.windX * 0.55 + swellDriftX;
    const driftZ = storm.windZ * 0.55 + swellDriftZ;
    p.x += (fx * p.speed + driftX) * dt;
    p.z += (fz * p.speed + driftZ) * dt;
    p.x = clamp(p.x, -WORLD_HALF_SIZE, WORLD_HALF_SIZE);
    p.z = clamp(p.z, -WORLD_HALF_SIZE, WORLD_HALF_SIZE);
    for (const isl of this.islands) {
      const dx = p.x - isl.x;
      const dz = p.z - isl.z;
      const d = Math.hypot(dx, dz);
      const minD = isl.radius + 2.8;
      if (d < minD && d > 1e-3) {
        p.x = isl.x + dx / d * minD;
        p.z = isl.z + dz / d * minD;
      }
    }
    for (const ti of this.treasureIslands) {
      const dx = p.x - ti.x;
      const dz = p.z - ti.z;
      const d = Math.hypot(dx, dz);
      const minD = ti.radius + 2.6;
      if (d < minD && d > 1e-3) {
        p.x = ti.x + dx / d * minD;
        p.z = ti.z + dz / d * minD;
      }
    }
  }
  updateIsland(isl, dt) {
    if (isl.owner !== -1 && isl.garrison > 0 && isl.underRaidBy === null) {
      const mult = 1 + isl.garrison * 0.28;
      isl.storedFood = Math.min(45, isl.storedFood + dt * 0.78 * mult * isl.foodRate);
      isl.storedDrinks = Math.min(36, isl.storedDrinks + dt * 0.62 * mult * isl.drinkRate);
      isl.storedSupplies = Math.min(65, isl.storedSupplies + dt * 0.58 * mult * isl.supplyRate);
    }
    if (isl.underRaidBy !== null) {
      const isPlayerAtk = isl.underRaidBy === 0 || isl.underRaidBy === 1;
      const pAttacker = isPlayerAtk ? this.players[isl.underRaidBy] : null;
      const aiAttacker = !isPlayerAtk ? this.aiCaptains[isl.underRaidBy - 2] : null;
      if (pAttacker && pAttacker.activeRaidIslandId !== isl.id) {
        isl.underRaidBy = null;
        return;
      }
      if (aiAttacker && (aiAttacker.activeRaidIslandId !== isl.id || aiAttacker.respawnTimer > 0)) {
        isl.underRaidBy = null;
        return;
      }
      if (!pAttacker && !aiAttacker) {
        isl.underRaidBy = null;
        return;
      }
      isl.raidTickTimer -= dt;
      if (isl.raidTickTimer <= 0) {
        isl.raidTickTimer = ISLAND_RAID_TICK_SEC;
        const atkOwnerId = pAttacker ? pAttacker.id : aiAttacker.ownerId;
        const atkX = pAttacker ? pAttacker.x : aiAttacker.x;
        const atkZ = pAttacker ? pAttacker.z : aiAttacker.z;
        const atkStrength = pAttacker ? this.getPlayerCombatPower(pAttacker) : this.getAICombatPower(aiAttacker);
        const defStrength = this.getIslandDefensePower(isl, atkOwnerId);
        if (pAttacker) pAttacker.shake = Math.max(pAttacker.shake, 0.4);
        this.events.push({
          type: "cannon",
          x: atkX,
          z: atkZ,
          tx: isl.x,
          tz: isl.z,
          playerId: pAttacker ? pAttacker.id : void 0
        });
        if (atkStrength > defStrength) {
          isl.garrison = Math.max(0, isl.garrison - 1);
          if (defStrength >= atkStrength * 0.82 && isl.garrison > 0) {
            if (pAttacker && pAttacker.crew > 2) pAttacker.crew -= 1;
            else if (aiAttacker && aiAttacker.crew > 2) aiAttacker.crew -= 1;
          }
        } else {
          if (pAttacker) pAttacker.crew = Math.max(0, pAttacker.crew - 1);
          else aiAttacker.crew = Math.max(0, aiAttacker.crew - 1);
          if (atkStrength >= defStrength * 0.82 && isl.garrison > 1) {
            isl.garrison -= 1;
          }
        }
        if (pAttacker) pAttacker.energy = clamp(pAttacker.energy - 2.5, 0, 100);
        else aiAttacker.energy = clamp(aiAttacker.energy - 2.5, 0, 100);
        isl.raidProgress = 1 - isl.garrison / Math.max(1, isl.initialDefenders);
        const remainingCrew = pAttacker ? pAttacker.crew : aiAttacker.crew;
        if (remainingCrew <= 0) {
          isl.storedSupplies += 22;
          isl.droppedWeapons += 1;
          const capturedDef = Math.max(2, Math.min(4, Math.ceil(isl.raidAttackerStartCrew * 0.35)));
          const garrisonGain = Math.max(1, Math.ceil(capturedDef * 0.5));
          const shipGain = Math.max(1, capturedDef - garrisonGain);
          isl.garrison = Math.min(14, isl.garrison + garrisonGain);
          if (isl.owner === 0 || isl.owner === 1) {
            const defCap = this.players[isl.owner];
            defCap.crew += shipGain;
            defCap.prisonersCaptured += capturedDef;
            this.setAlert(
              defCap,
              `${isl.name} successfully defended! +${capturedDef} prisoners recruited & supplies dropped at dock!`,
              "info",
              3.8
            );
            this.events.push({ type: "coin", x: isl.dockX, z: isl.dockZ, playerId: isl.owner });
          } else if (isl.owner >= 2) {
            const defAI = this.aiCaptains[isl.owner - 2];
            if (defAI && defAI.respawnTimer <= 0) {
              defAI.crew = Math.min(defAI.maxCrew, defAI.crew + shipGain);
            }
          }
          isl.underRaidBy = null;
          isl.raidProgress = 0;
          if (pAttacker) this.handleTotalCrewLoss(pAttacker);
          else this.handleAITotalCrewLoss(aiAttacker);
          return;
        }
        if (isl.garrison <= 0) {
          const prevOwner = isl.owner;
          const capturedPrisoners = Math.max(2, Math.ceil(isl.initialDefenders * 0.75) + 1);
          const station = Math.min(3, Math.max(1, Math.ceil(isl.initialDefenders * 0.5)));
          const minEnlargedCrew = isl.raidAttackerStartCrew + Math.max(1, Math.ceil(isl.initialDefenders * 0.5));
          if (pAttacker) {
            const newCrew = Math.max(pAttacker.crew + capturedPrisoners, minEnlargedCrew);
            const netRecruited = newCrew - pAttacker.crew;
            pAttacker.crew = newCrew;
            pAttacker.prisonersCaptured += capturedPrisoners;
            isl.owner = pAttacker.id;
            isl.garrison = station;
            isl.underRaidBy = null;
            isl.raidProgress = 0;
            pAttacker.activeRaidIslandId = null;
            pAttacker.food += Math.floor(isl.storedFood);
            pAttacker.drinks += Math.floor(isl.storedDrinks);
            pAttacker.supplies += Math.floor(isl.storedSupplies) + 15;
            pAttacker.weaponsBonus += isl.droppedWeapons;
            isl.storedFood = 0;
            isl.storedDrinks = 0;
            isl.storedSupplies = 0;
            isl.droppedWeapons = 0;
            pAttacker.shake = 0.85;
            this.events.push({ type: "territory_shift", x: isl.x, z: isl.z, owner: pAttacker.id, playerId: pAttacker.id });
            this.events.push({ type: "coin", x: isl.dockX, z: isl.dockZ, playerId: pAttacker.id });
            this.setAlert(
              pAttacker,
              `${isl.name} captured! +${netRecruited} prisoners joined your crew (${station} garrisoned)!`,
              "info",
              3.6
            );
          } else if (aiAttacker) {
            const newCrew = Math.max(aiAttacker.crew + capturedPrisoners, minEnlargedCrew);
            aiAttacker.crew = Math.min(aiAttacker.maxCrew, newCrew);
            isl.owner = aiAttacker.ownerId;
            isl.garrison = station;
            isl.underRaidBy = null;
            isl.raidProgress = 0;
            aiAttacker.activeRaidIslandId = null;
            aiAttacker.food += Math.floor(isl.storedFood);
            aiAttacker.drinks += Math.floor(isl.storedDrinks);
            aiAttacker.supplies += Math.floor(isl.storedSupplies) + 12;
            isl.storedFood = 0;
            isl.storedDrinks = 0;
            isl.storedSupplies = 0;
            isl.droppedWeapons = 0;
            this.events.push({ type: "territory_shift", x: isl.x, z: isl.z, owner: aiAttacker.ownerId });
            this.events.push({ type: "coin", x: isl.dockX, z: isl.dockZ });
          }
          if ((prevOwner === 0 || prevOwner === 1) && prevOwner !== atkOwnerId) {
            const loser = this.players[prevOwner];
            loser.shake = 0.7;
            const captorName = pAttacker ? pAttacker.name : aiAttacker.name;
            this.setAlert(loser, `${isl.name} was captured by ${captorName}!`, "danger", 3.8);
          }
          this.checkWinCondition();
        }
      }
    }
  }
  updateMonster(m, dt) {
    m.bobPhase += dt * 2.4;
    m.attackCooldown = Math.max(0, m.attackCooldown - dt);
    if (m.hp <= 0) {
      m.respawnTimer -= dt;
      if (m.respawnTimer <= 0) {
        m.hp = m.maxHp;
        m.x = m.homeX;
        m.z = m.homeZ;
      }
      return;
    }
    let target = null;
    let bestD = MONSTER_AGGRO_RANGE;
    for (let pi = 0; pi < this.playerCount; pi++) {
      const p = this.players[pi];
      const d = dist2D(m.x, m.z, p.x, p.z);
      if (d < bestD && dist2D(p.x, p.z, m.homeX, m.homeZ) < 48) {
        bestD = d;
        target = p;
      }
    }
    if (target) {
      const dx = target.x - m.x;
      const dz = target.z - m.z;
      const d = Math.hypot(dx, dz) || 1;
      m.yaw = Math.atan2(-dx, -dz);
      if (d > 5.5) {
        m.x += dx / d * 7.2 * dt;
        m.z += dz / d * 7.2 * dt;
      }
      if (d <= MONSTER_HIT_RANGE && m.attackCooldown <= 0) {
        m.attackCooldown = 2.4;
        target.hp = Math.max(0, target.hp - 14);
        target.shake = Math.max(target.shake, 0.75);
        this.events.push({ type: "monster", x: m.x, z: m.z, playerId: target.id });
        const fireKey = target.id === 0 ? "E" : "Enter";
        this.setAlert(target, `Sea monster attacked! Fire cannons ([${fireKey}])!`, "danger", 2.4);
        if (target.hp <= 0) {
          target.hp = 55;
          target.crew = Math.max(2, target.crew - 1);
          target.x = PLAYER_START_X[target.id];
          target.z = target.id === 0 ? 4 : -4;
        }
      }
    } else {
      m.patrolAngle += dt * 0.38;
      const tx = m.homeX + Math.cos(m.patrolAngle) * 18;
      const tz = m.homeZ + Math.sin(m.patrolAngle) * 18;
      const dx = tx - m.x;
      const dz = tz - m.z;
      m.yaw = Math.atan2(-dx, -dz);
      m.x += dx * dt * 0.9;
      m.z += dz * dt * 0.9;
    }
  }
  updateContextPrompt(p) {
    const kRaid = p.id === 0 ? "E" : "Enter";
    const kTrade = p.id === 0 ? "T" : "P";
    const kSec = p.id === 0 ? "Q" : "/";
    const rival = this.players[p.id === 0 ? 1 : 0];
    if (p.activeRaidIslandId !== null) {
      p.contextPrompt = `[${kSec}] Retreat from Raid`;
      return;
    }
    const treasureDock = this.nearestTreasureDock(p);
    if (treasureDock) {
      if (treasureDock.looted) {
        p.contextPrompt = `${treasureDock.name} (Looted)`;
      } else {
        p.contextPrompt = `${treasureDock.name} (Hidden Treasure): [${kTrade}] Collect Treasure & Artifact!`;
      }
      return;
    }
    const dock = this.nearestDock(p);
    if (dock) {
      if (dock.owner === p.id) {
        const upgCost = UPGRADE_BASE_COST * p.speedLevel;
        const upgText = p.speedLevel < 4 ? ` | [${kSec}] Upgrade Speed (${upgCost})` : "";
        p.contextPrompt = `${dock.name}: [${kTrade}] Collect & Garrison (+2)${upgText}`;
        return;
      }
      if (dock.owner === -1 && dock.garrison === 0) {
        p.contextPrompt = `${dock.name} (Neutral): [${kRaid}] Capture / Colonize`;
        return;
      }
      p.contextPrompt = `${dock.name} (Garrison: ${dock.garrison}): [${kRaid}] Start Raid!`;
      return;
    }
    const merchant = this.nearestMerchant(p);
    if (merchant) {
      if (merchant.tradeCooldowns[p.id] > 0) {
        p.contextPrompt = `Merchant ${merchant.name}: Restocking (${Math.ceil(merchant.tradeCooldowns[p.id])}s)`;
      } else {
        const deal = this.describeMerchantTrade(p, merchant);
        p.contextPrompt = `Merchant ${merchant.name}: [${kTrade}] ${deal.prompt}`;
      }
      return;
    }
    const kLock = p.id === 0 ? "G" : "O";
    const formatShipCombat = (dist) => {
      if (dist <= BOARDING_RANGE) {
        if (p.boardingCooldown <= 0) return `[${kRaid}] Board & Capture!`;
        if (p.cannonCooldown <= 0) return `[${kRaid}] Broadside (Board ${Math.ceil(p.boardingCooldown)}s)`;
        return `Reloading (${p.cannonCooldown.toFixed(1)}s) \u2022 Board (${Math.ceil(p.boardingCooldown)}s)`;
      }
      if (dist <= CANNON_RANGE) {
        return p.cannonCooldown > 0 ? `Cannons Reloading (${p.cannonCooldown.toFixed(1)}s)` : `[${kRaid}] Broadside`;
      }
      return "Sail closer to fire";
    };
    const locked = this.getLockedTargetInfo(p);
    if (locked) {
      const combatStr = formatShipCombat(locked.dist);
      p.contextPrompt = `LOCKED: ${locked.name} (HP ${Math.round(locked.hp)} \u2022 Crew ${locked.crew}) \u2014 ${combatStr} | [${kLock}] Unlock`;
      return;
    }
    if (this.playerCount === 2) {
      const rd = dist2D(p.x, p.z, rival.x, rival.z);
      if (rd <= TRADE_RANGE) {
        const deal = this.describeRivalTrade(p, rival);
        const tradeStr = p.tradeCooldown > 0 ? `Trade (${Math.ceil(p.tradeCooldown)}s)` : `[${kTrade}] ${deal.prompt}`;
        p.contextPrompt = `Rival Ship: ${tradeStr} | ${formatShipCombat(rd)} | [${kLock}] Lock`;
        return;
      }
      if (rd <= CANNON_RANGE) {
        p.contextPrompt = `Rival in Range: ${formatShipCombat(rd)} | [${kLock}] Lock`;
        return;
      }
    }
    const nearAI = this.nearestAI(p.x, p.z, CANNON_RANGE);
    if (nearAI) {
      const ad = dist2D(p.x, p.z, nearAI.x, nearAI.z);
      const combatStr = formatShipCombat(ad);
      if (ad <= TRADE_RANGE) {
        const tradeStr = p.tradeCooldown > 0 ? `Trade (${Math.ceil(p.tradeCooldown)}s)` : `[${kTrade}] Trade`;
        p.contextPrompt = `${nearAI.name} (Crew ${nearAI.crew}): ${tradeStr} | ${combatStr} | [${kLock}] Lock`;
      } else {
        p.contextPrompt = `${nearAI.name} (Crew ${nearAI.crew}): ${combatStr} | [${kLock}] Lock`;
      }
      return;
    }
    const lockableAI = this.nearestAI(p.x, p.z, LOCK_ON_RANGE);
    if (lockableAI) {
      p.contextPrompt = `${lockableAI.name} spotted: [${kLock}] Lock Target for Close Raid`;
      return;
    }
    for (const m of this.monsters) {
      if (m.hp > 0 && dist2D(p.x, p.z, m.x, m.z) <= CANNON_RANGE + 4) {
        p.contextPrompt = p.cannonCooldown > 0 ? `Sea Monster: Cannons Reloading (${p.cannonCooldown.toFixed(1)}s)...` : `Sea Monster: [${kRaid}] Fire Cannons!`;
        return;
      }
    }
    p.contextPrompt = "";
  }
  checkWinCondition() {
    if (this.screen !== "playing") return;
    const c0 = this.getOwnedIslandCount(0);
    const c1 = this.playerCount === 2 ? this.getOwnedIslandCount(1) : 0;
    if (c0 >= ISLANDS_TO_WIN) {
      this.screen = "gameover";
      this.winnerId = 0;
      this.winReason = `${this.players[0].name} conquered ${c0} islands and forged a maritime empire!`;
    } else if (this.playerCount === 2 && c1 >= ISLANDS_TO_WIN) {
      this.screen = "gameover";
      this.winnerId = 1;
      this.winReason = `${this.players[1].name} conquered ${c1} islands and forged a maritime empire!`;
    } else {
      for (const ai of this.aiCaptains) {
        const cai = this.getOwnedIslandCount(ai.ownerId);
        if (cai >= ISLANDS_TO_WIN) {
          this.screen = "gameover";
          this.winnerId = ai.ownerId;
          this.winReason = `${ai.name} conquered ${cai} islands and seized the maritime empire!`;
          return;
        }
      }
    }
  }
  finishByTimer() {
    const s0 = this.getImperialScore(0);
    this.screen = "gameover";
    if (this.playerCount === 1) {
      let bestAi = null;
      let bestAiScore = -1;
      for (const ai of this.aiCaptains) {
        const sc = this.getAIImperialScore(ai);
        if (sc > bestAiScore) {
          bestAiScore = sc;
          bestAi = ai;
        }
      }
      if (!bestAi || s0 > bestAiScore) {
        this.winnerId = 0;
        this.winReason = bestAi ? `Time's up! ${this.players[0].name} achieved the highest Empire Score (${s0} vs ${bestAi.name}'s ${bestAiScore}).` : `Time's up! ${this.players[0].name} forged a maritime empire with ${s0} Empire Score.`;
      } else if (bestAiScore > s0) {
        this.winnerId = bestAi.ownerId;
        this.winReason = `Time's up! ${bestAi.name} achieved the highest Empire Score (${bestAiScore} vs ${s0}).`;
      } else {
        this.winnerId = -1;
        this.winReason = `Time's up! ${this.players[0].name} and ${bestAi.name} tied with an equal Empire Score (${s0}).`;
      }
      return;
    }
    const s1 = this.getImperialScore(1);
    if (s0 > s1) {
      this.winnerId = 0;
      this.winReason = `Time's up! ${this.players[0].name} achieved the highest Empire Score (${s0} - ${s1}).`;
    } else if (s1 > s0) {
      this.winnerId = 1;
      this.winReason = `Time's up! ${this.players[1].name} achieved the highest Empire Score (${s1} - ${s0}).`;
    } else {
      this.winnerId = -1;
      this.winReason = `Time's up! Both captains tied with an equal Empire Score (${s0} - ${s1}).`;
    }
  }
  getSnapshot() {
    const p0 = this.players[0];
    const p1 = this.players[1];
    const i0 = this.getOwnedIslandCount(0);
    const i1 = this.playerCount === 2 ? this.getOwnedIslandCount(1) : 0;
    const e0 = this.getPlayerEscorts(0).length;
    const e1 = this.playerCount === 2 ? this.getPlayerEscorts(1).length : 0;
    return {
      screen: this.screen,
      playerCount: this.playerCount,
      timeRemaining: Math.ceil(this.timeRemaining),
      score: this.getImperialScore(0),
      lives: p0.crew,
      winnerId: this.winnerId,
      winReason: this.winReason,
      difficulty: this.difficulty,
      aiCount: this.aiCount,
      swellIntensity: Math.round(this.swellIntensity * 100) / 100,
      player: {
        x: Math.round(p0.x * 10) / 10,
        z: Math.round(p0.z * 10) / 10,
        hp: Math.round(p0.hp),
        crew: p0.crew,
        islands: i0,
        gold: Math.floor(p0.gold),
        escorts: e0
      },
      players: [
        {
          name: p0.name,
          x: Math.round(p0.x * 10) / 10,
          z: Math.round(p0.z * 10) / 10,
          hp: Math.round(p0.hp),
          maxHp: Math.round(p0.maxHp),
          crew: p0.crew,
          energy: Math.round(p0.energy),
          satisfaction: Math.round(p0.satisfaction),
          food: Math.floor(p0.food),
          drinks: Math.floor(p0.drinks),
          supplies: Math.floor(p0.supplies),
          gold: Math.floor(p0.gold),
          speedLevel: p0.speedLevel,
          islands: i0,
          escorts: e0,
          lockedTargetOwnerId: p0.lockedTargetOwnerId,
          repairing: p0.repairing,
          raiding: p0.activeRaidIslandId !== null,
          tradesCompleted: p0.tradesCompleted,
          treasureGold: p0.treasureGold,
          artifacts: p0.artifacts.slice(),
          contextPrompt: p0.contextPrompt,
          cannonCooldown: Math.round(p0.cannonCooldown * 100) / 100,
          cannonCooldownMax: p0.cannonCooldownMax,
          boardingCooldown: Math.round(p0.boardingCooldown * 100) / 100,
          inStorm: p0.inStormIntensity > 0.15,
          stormIntensity: Math.round(p0.inStormIntensity * 100) / 100,
          stormWindAlign: Math.round(p0.stormWindAlign * 100) / 100
        },
        {
          name: p1.name,
          x: Math.round(p1.x * 10) / 10,
          z: Math.round(p1.z * 10) / 10,
          hp: Math.round(p1.hp),
          maxHp: Math.round(p1.maxHp),
          crew: p1.crew,
          energy: Math.round(p1.energy),
          satisfaction: Math.round(p1.satisfaction),
          food: Math.floor(p1.food),
          drinks: Math.floor(p1.drinks),
          supplies: Math.floor(p1.supplies),
          gold: Math.floor(p1.gold),
          speedLevel: p1.speedLevel,
          islands: i1,
          escorts: e1,
          lockedTargetOwnerId: p1.lockedTargetOwnerId,
          repairing: p1.repairing,
          raiding: p1.activeRaidIslandId !== null,
          tradesCompleted: p1.tradesCompleted,
          treasureGold: p1.treasureGold,
          artifacts: p1.artifacts.slice(),
          contextPrompt: p1.contextPrompt,
          cannonCooldown: Math.round(p1.cannonCooldown * 100) / 100,
          cannonCooldownMax: p1.cannonCooldownMax,
          boardingCooldown: Math.round(p1.boardingCooldown * 100) / 100,
          inStorm: p1.inStormIntensity > 0.15,
          stormIntensity: Math.round(p1.inStormIntensity * 100) / 100,
          stormWindAlign: Math.round(p1.stormWindAlign * 100) / 100
        }
      ],
      escorts: this.escorts.filter((e) => e.hp > 0).map((e) => ({
        id: e.id,
        ownerId: e.ownerId,
        name: e.name,
        x: Math.round(e.x * 10) / 10,
        z: Math.round(e.z * 10) / 10,
        hp: Math.round(e.hp),
        crew: e.crew
      })),
      aiCaptains: this.aiCaptains.map((ai) => ({
        id: ai.id,
        ownerId: ai.ownerId,
        name: ai.name,
        tier: ai.tier,
        x: Math.round(ai.x * 10) / 10,
        z: Math.round(ai.z * 10) / 10,
        hp: Math.round(ai.hp),
        crew: ai.crew,
        islands: this.getOwnedIslandCount(ai.ownerId),
        escorts: this.getEscortsByOwner(ai.ownerId).length,
        colorCss: ai.colorCss,
        targetType: ai.targetType
      })),
      islands: this.islands.map((isl) => ({
        id: isl.id,
        name: isl.name,
        owner: isl.owner,
        garrison: isl.garrison
      })),
      treasureIslands: this.treasureIslands.map((ti) => ({
        id: ti.id,
        name: ti.name,
        x: ti.x,
        z: ti.z,
        discovered: ti.discovered,
        looted: ti.looted,
        lootedBy: ti.lootedBy,
        artifactId: ti.artifactId
      })),
      merchants: this.merchants.map((ms) => ({
        id: ms.id,
        name: ms.name,
        x: Math.round(ms.x * 10) / 10,
        z: Math.round(ms.z * 10) / 10,
        crew: ms.crew,
        offerType: ms.offerType
      })),
      storms: this.storms.map((s) => ({
        id: s.id,
        name: s.name,
        x: Math.round(s.x * 10) / 10,
        z: Math.round(s.z * 10) / 10,
        radius: s.radius,
        windAngle: Math.round(s.windAngle * 100) / 100,
        intensity: Math.round(s.intensity * 100) / 100
      }))
    };
  }
};

// src/world.ts
import * as THREE3 from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
var GameWorld = class {
  scene;
  titleCamera;
  cameras;
  oceanMat;
  shoreTexture;
  shipRoots;
  escortVisuals = [];
  sinkingShipVisuals = [];
  lockReticles = [];
  aiShipRoots = [];
  merchantRoots = [];
  islandVisuals = [];
  treasureVisuals = [];
  stormVisuals = [];
  monsterVisuals = [];
  particles = [];
  cannonballs = [];
  sunLight;
  calmFogColor = new THREE3.Color(7780568);
  stormFogColor = new THREE3.Color(2242120);
  tmpFogColor = new THREE3.Color();
  elapsed = 0;
  // Shared particle geometries & materials
  sparkGeo = new THREE3.OctahedronGeometry(0.42, 0);
  smokeGeo = new THREE3.DodecahedronGeometry(0.65, 0);
  ballGeo = new THREE3.SphereGeometry(0.32, 8, 6);
  goldMat = new THREE3.MeshStandardMaterial({
    color: 16766287,
    emissive: 16752640,
    emissiveIntensity: 1.4,
    roughness: 0.25,
    metalness: 0.85
  });
  mysticMat = new THREE3.MeshStandardMaterial({
    color: 8321535,
    emissive: 3065046,
    emissiveIntensity: 1.35,
    roughness: 0.2,
    metalness: 0.65
  });
  smokeMat = new THREE3.MeshStandardMaterial({
    color: 15265008,
    roughness: 0.95,
    transparent: true,
    opacity: 0.78
  });
  splashMat = new THREE3.MeshStandardMaterial({
    color: 14677759,
    emissive: 7198202,
    emissiveIntensity: 0.4,
    roughness: 0.3
  });
  woodMat = new THREE3.MeshStandardMaterial({
    color: 14195538,
    emissive: 8145426,
    emissiveIntensity: 0.5,
    roughness: 0.7
  });
  ballMat = new THREE3.MeshStandardMaterial({
    color: 2237480,
    roughness: 0.4,
    metalness: 0.8
  });
  constructor() {
    this.scene = new THREE3.Scene();
    this.scene.fog = new THREE3.FogExp2(7780568, 125e-5);
    this.titleCamera = new THREE3.PerspectiveCamera(46, 16 / 9, 1, 1400);
    this.cameras = [
      new THREE3.PerspectiveCamera(48, 8 / 9, 1, 900),
      new THREE3.PerspectiveCamera(48, 8 / 9, 1, 900)
    ];
    this.shipRoots = [new THREE3.Group(), new THREE3.Group()];
    this.scene.add(this.shipRoots[0], this.shipRoots[1]);
    const hemi = new THREE3.HemisphereLight(12314367, 1722726, 1.35);
    this.scene.add(hemi);
    this.sunLight = new THREE3.DirectionalLight(16773584, 2.55);
    this.sunLight.position.set(140, 220, 120);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 20;
    this.sunLight.shadow.camera.far = 760;
    const d = 350;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -5e-4;
    this.scene.add(this.sunLight);
    const rim = new THREE3.DirectionalLight(7259903, 0.65);
    rim.position.set(-180, 95, -150);
    this.scene.add(rim);
    const skyGeo = new THREE3.SphereGeometry(1200, 24, 16);
    const skyMat = new THREE3.ShaderMaterial({
      side: THREE3.BackSide,
      depthWrite: false,
      uniforms: {
        uZenith: { value: new THREE3.Color("#1d6ca8") },
        uHorizon: { value: new THREE3.Color("#9ed8ee") },
        uGround: { value: new THREE3.Color("#0c3b5e") }
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldDir = normalize(mat3(modelMatrix) * position);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform vec3 uZenith;
        uniform vec3 uHorizon;
        uniform vec3 uGround;
        varying vec3 vWorldDir;
        void main() {
          float h = clamp(vWorldDir.y, -1.0, 1.0);
          vec3 col = h >= 0.0
            ? mix(uHorizon, uZenith, pow(max(h, 1e-4), 0.55))
            : mix(uHorizon, uGround, pow(max(-h, 1e-4), 0.45));
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });
    this.scene.add(new THREE3.Mesh(skyGeo, skyMat));
    const shoreSize = 256;
    const shoreData = new Uint8Array(shoreSize * shoreSize * 4);
    this.shoreTexture = new THREE3.DataTexture(shoreData, shoreSize, shoreSize, THREE3.RGBAFormat);
    this.shoreTexture.magFilter = THREE3.LinearFilter;
    this.shoreTexture.minFilter = THREE3.LinearFilter;
    this.shoreTexture.wrapS = THREE3.ClampToEdgeWrapping;
    this.shoreTexture.wrapT = THREE3.ClampToEdgeWrapping;
    this.shoreTexture.needsUpdate = true;
    const oceanGeo = new THREE3.PlaneGeometry(2400, 2400, 220, 220);
    oceanGeo.rotateX(-Math.PI / 2);
    this.oceanMat = new THREE3.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uWorldHalf: { value: WORLD_HALF_SIZE },
        uShoreExtent: { value: WORLD_HALF_SIZE + 44 },
        uShoreMap: { value: this.shoreTexture },
        uAbyssColor: { value: new THREE3.Color("#052a4a") },
        uDeepColor: { value: new THREE3.Color("#084b78") },
        uMidColor: { value: new THREE3.Color("#0e78a6") },
        uShallowColor: { value: new THREE3.Color("#25c2c9") },
        uStormColor: { value: new THREE3.Color("#081a29") },
        uSkyReflectColor: { value: new THREE3.Color("#9ce0f7") },
        uSunColor: { value: new THREE3.Color("#fff5d6") },
        uFoamColor: { value: new THREE3.Color("#ecfbff") },
        uSunDir: { value: new THREE3.Vector3(140, 220, 120).normalize() },
        uFogColor: { value: new THREE3.Color(7780568) },
        uFogDensity: { value: 125e-5 },
        uSwellIntensity: { value: 0 },
        uSwellDir: { value: new THREE3.Vector2(0.81, 0.58) },
        uStorms: {
          value: [
            new THREE3.Vector4(0, 0, 1, 0),
            new THREE3.Vector4(0, 0, 1, 0),
            new THREE3.Vector4(0, 0, 1, 0),
            new THREE3.Vector4(0, 0, 1, 0),
            new THREE3.Vector4(0, 0, 1, 0),
            new THREE3.Vector4(0, 0, 1, 0)
          ]
        }
      },
      vertexShader: `
        uniform float uTime;
        uniform float uSwellIntensity;
        uniform vec2 uSwellDir;
        uniform vec4 uStorms[6];
        varying vec3 vWorldPos;
        varying vec3 vNormalW;
        varying float vWave;
        varying float vStormFactor;

        void addWave(vec2 p, vec2 dir, float freq, float speed, float amp, inout float h, inout vec2 grad) {
          float phase = dot(p, dir) * freq + uTime * speed;
          float s = sin(phase);
          float c = cos(phase);
          // Sharper crests via trochoid-like shaping
          h += (s + 0.20 * sin(phase * 2.0)) * amp;
          float dPhase = (c + 0.40 * cos(phase * 2.0)) * amp * freq;
          grad += dir * dPhase;
        }

        void main() {
          vec3 pos = position;
          float stormF = 0.0;
          for (int i = 0; i < 6; i++) {
            float d = length(pos.xz - uStorms[i].xy);
            float f = (1.0 - smoothstep(uStorms[i].z * 0.22, uStorms[i].z * 1.18, d)) * uStorms[i].w;
            stormF = max(stormF, f);
          }

          float rough = 1.0 + stormF * 3.05 + uSwellIntensity * 1.15;
          float h = 0.0;
          vec2 grad = vec2(0.0);

          // 4 non-orthogonal wave octaves for organic, non-grid ocean rollers
          addWave(pos.xz, normalize(vec2( 0.86,  0.51)), 0.072, 1.40, 0.38 * rough, h, grad);
          addWave(pos.xz, normalize(vec2(-0.42,  0.91)), 0.112, 1.90, 0.25 * rough, h, grad);
          addWave(pos.xz, normalize(vec2( 0.94, -0.34)), 0.165, 2.25, 0.16 * rough, h, grad);
          addWave(pos.xz, normalize(vec2(-0.78, -0.62)), 0.230, 2.75, 0.10 * rough, h, grad);

          // Extra steep choppy cross-waves inside storm zones
          if (stormF > 0.01) {
            addWave(pos.xz, normalize(vec2( 0.34, -0.94)), 0.285, 3.60, 0.42 * stormF, h, grad);
            addWave(pos.xz, normalize(vec2(-0.92,  0.39)), 0.350, 4.10, 0.28 * stormF, h, grad);
          }

          // Directional ocean swell + storm surge
          float swellAmp = (0.50 * uSwellIntensity + 0.82 * stormF);
          if (swellAmp > 0.001) {
            addWave(pos.xz, normalize(uSwellDir), 0.058, 1.95, swellAmp, h, grad);
          }

          pos.y += h;
          vWave = h;
          vStormFactor = stormF;
          vNormalW = normalize(vec3(-grad.x * 1.5, 1.0, -grad.y * 1.5));
          vec4 wp = modelMatrix * vec4(pos, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uWorldHalf;
        uniform float uShoreExtent;
        uniform sampler2D uShoreMap;
        uniform vec3 uAbyssColor;
        uniform vec3 uDeepColor;
        uniform vec3 uMidColor;
        uniform vec3 uShallowColor;
        uniform vec3 uStormColor;
        uniform vec3 uSkyReflectColor;
        uniform vec3 uSunColor;
        uniform vec3 uFoamColor;
        uniform vec3 uSunDir;
        uniform vec3 uFogColor;
        uniform float uFogDensity;
        uniform float uSwellIntensity;
        uniform vec2 uSwellDir;
        varying vec3 vWorldPos;
        varying vec3 vNormalW;
        varying float vWave;
        varying float vStormFactor;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        float vnoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }

        float fbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
          for (int i = 0; i < 3; i++) {
            v += a * vnoise(p);
            p = rot * p * 2.06 + vec2(11.3, 7.1);
            a *= 0.5;
          }
          return v;
        }

        // Sharp organic caustic web from dual-layer ridged noise
        float causticPattern(vec2 p, float t) {
          float a = abs(vnoise(p * 0.24 + vec2(t * 0.35, -t * 0.24)) * 2.0 - 1.0);
          float b = abs(vnoise(p * 0.29 + vec2(-t * 0.28, t * 0.38) + vec2(a * 1.4, -a * 1.1)) * 2.0 - 1.0);
          float ridge = 1.0 - min(a, b);
          return pow(clamp(ridge, 0.0, 1.0), 4.0);
        }

        void main() {
          vec2 p = vWorldPos.xz;
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 L = normalize(uSunDir);

          // Sample baked island shoreline & bathymetry map
          vec2 shoreUv = (p / (uShoreExtent * 2.0)) + 0.5;
          vec3 shoreData = (shoreUv.x > 0.0 && shoreUv.x < 1.0 && shoreUv.y > 0.0 && shoreUv.y < 1.0)
            ? texture2D(uShoreMap, shoreUv).rgb
            : vec3(0.0, 0.0, 0.5);
          float shallowMask = shoreData.r;
          float surfMask = shoreData.g;
          float bathy = shoreData.b;

          // Multi-scale organic domain-warped ripples (zero grid artifacts)
          float t = uTime;
          vec2 driftA = vec2(t * 0.45, t * 0.30);
          vec2 driftB = vec2(-t * 0.34, t * 0.50);
          float nA = fbm(p * 0.085 + driftA);
          float nB = fbm(p * 0.165 + driftB + vec2(nA * 1.5, -nA * 1.2));
          float nFine = vnoise(p * 0.46 + vec2(nB * 1.8 - t * 0.75, t * 0.6));

          // Strong ripple normal perturbation for crisp stylized 3D wave facets
          float eps = 0.42;
          float nx = fbm((p + vec2(eps, 0.0)) * 0.16 + driftB) - fbm((p - vec2(eps, 0.0)) * 0.16 + driftB);
          float nz = fbm((p + vec2(0.0, eps)) * 0.16 + driftB) - fbm((p - vec2(0.0, eps)) * 0.16 + driftB);
          float detailStr = 1.15 + vStormFactor * 0.65;
          vec3 N = normalize(vNormalW + vec3(-nx * detailStr, 0.0, -nz * detailStr));

          // Rich depth & bathymetry color variation
          float radialDepth = clamp(length(p) / (uWorldHalf * 1.32), 0.0, 1.0);
          vec3 oceanCol = mix(uMidColor, uDeepColor, clamp(radialDepth * 0.8 + (1.0 - bathy) * 0.32, 0.0, 1.0));
          oceanCol = mix(oceanCol, uAbyssColor, smoothstep(0.55, 1.15, radialDepth));
          // Luminous turquoise-emerald coastal shallows around every island
          oceanCol = mix(oceanCol, uShallowColor, smoothstep(0.05, 0.82, shallowMask) * 0.90);
          // Dark brooding slate-navy inside storms
          oceanCol = mix(oceanCol, uStormColor, clamp(vStormFactor * 0.80, 0.0, 0.80));

          // Sculpted wave trough-to-crest lighting & turquoise subsurface scattering
          float ndotl = max(dot(N, L), 0.0);
          float crestHeight = smoothstep(-0.45, 0.85, vWave + (nB - 0.5) * 0.45);
          vec3 troughTint = oceanCol * 0.62;
          vec3 crestTint = oceanCol * 1.18 + vec3(0.04, 0.24, 0.28) * (1.0 - vStormFactor * 0.75);
          vec3 col = mix(troughTint, crestTint, clamp(crestHeight * 0.72 + ndotl * 0.42, 0.0, 1.0));

          // Underwater sunlit caustic web (strongest in shallows, subtle in open sea, hidden in storms)
          float caust = causticPattern(p + vec2(nA * 2.2, nB * 2.2), t);
          col += vec3(0.14, 0.44, 0.50) * caust * (0.24 + shallowMask * 0.55) * (1.0 - vStormFactor * 0.85);

          // Fresnel sky reflection (grazing angles reflect bright sky, darkened in storms)
          float fresnel = pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 3.0);
          vec3 skyRef = mix(uSkyReflectColor, vec3(0.24, 0.36, 0.46), vStormFactor * 0.85);
          col = mix(col, skyRef, fresnel * 0.56);

          // Crisp sunlit specular glints dancing on ripples & wave crests
          vec3 H = normalize(L + V);
          float specBroad = pow(max(dot(N, H), 0.0), 22.0) * 0.26;
          float specSparkle = pow(max(dot(N, H), 0.0), 85.0) * (0.55 + nFine * 0.85);
          float sunVis = 1.0 - vStormFactor * 0.82;
          col += uSunColor * (specBroad + specSparkle) * sunVis;

          // Organic whitecap sea foam on steep crests & wind-swept waves
          float foamNoise = fbm(p * 0.24 + vec2(nA * 2.0 - t * 0.60, nB * 1.8 + t * 0.48));
          float crestMask = smoothstep(0.24 - vStormFactor * 0.22, 0.92, vWave + (nB - 0.46) * 0.62);
          float whitecap = smoothstep(0.48 - vStormFactor * 0.14, 0.72, foamNoise) * (crestMask * (0.62 + vStormFactor * 0.52 + uSwellIntensity * 0.28));

          // Crisp fine foam lace in active wave bands
          float wisp = smoothstep(0.68 - vStormFactor * 0.10, 0.83, foamNoise * 0.62 + nFine * 0.38) * (0.26 + vStormFactor * 0.30);

          // Animated lapping shoreline surf waves around islands
          float surfWave = sin(surfMask * 16.0 + t * 2.6 + nA * 3.2) * 0.5 + 0.5;
          float shoreFoam = smoothstep(0.14, 0.90, surfMask) * smoothstep(0.30, 0.76, surfWave + surfMask * 0.44) * 0.86;

          float totalFoam = clamp(whitecap + wisp + shoreFoam, 0.0, 0.90);
          vec3 foamTint = mix(uFoamColor, vec3(0.72, 0.84, 0.92), vStormFactor * 0.45);
          col = mix(col, foamTint, totalFoam);

          // Outer world border reef darkening
          float edge = smoothstep(uWorldHalf - 8.0, uWorldHalf + 42.0, max(abs(p.x), abs(p.y)));
          col = mix(col, uAbyssColor * 0.55, edge);

          // Apply exponential distance fog matching scene.fog for seamless horizon blending
          float camDist = length(cameraPosition - vWorldPos);
          float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * camDist * camDist);
          col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });
    const ocean = new THREE3.Mesh(oceanGeo, this.oceanMat);
    ocean.receiveShadow = true;
    this.scene.add(ocean);
    for (let i = 0; i < 130; i++) {
      const m = new THREE3.Mesh(this.sparkGeo, this.goldMat);
      m.visible = false;
      this.scene.add(m);
      this.particles.push({ mesh: m, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, gravity: 9, scale0: 1 });
    }
    for (let i = 0; i < 16; i++) {
      const bm = new THREE3.Mesh(this.ballGeo, this.ballMat);
      bm.visible = false;
      this.scene.add(bm);
      this.cannonballs.push({ mesh: bm, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0 });
    }
  }
  bakeShoreTexture(sim2) {
    const size = 256;
    const data = this.shoreTexture.image.data;
    const extent = WORLD_HALF_SIZE + 44;
    const allIslands = [];
    for (const isl of sim2.islands) allIslands.push({ x: isl.x, z: isl.z, r: isl.radius });
    for (const ti of sim2.treasureIslands) allIslands.push({ x: ti.x, z: ti.z, r: ti.radius });
    for (let y = 0; y < size; y++) {
      const wz = ((y + 0.5) / size - 0.5) * extent * 2;
      for (let x = 0; x < size; x++) {
        const wx = ((x + 0.5) / size - 0.5) * extent * 2;
        let minEdgeDist = 9999;
        for (let i = 0; i < allIslands.length; i++) {
          const isl = allIslands[i];
          const d = Math.hypot(wx - isl.x, wz - isl.z) - isl.r;
          if (d < minEdgeDist) minEdgeDist = d;
        }
        const shallow = Math.max(0, Math.min(1, 1 - Math.max(0, minEdgeDist) / 26));
        const surf = Math.max(0, Math.min(1, 1 - Math.max(0, minEdgeDist) / 6.5));
        const bathy = 0.5 + 0.28 * Math.sin(wx * 0.014 + wz * 9e-3) + 0.22 * Math.cos(wx * 0.011 - wz * 0.017);
        const idx = (y * size + x) * 4;
        data[idx + 0] = Math.round(shallow * 255);
        data[idx + 1] = Math.round(surf * 255);
        data[idx + 2] = Math.round(Math.max(0, Math.min(1, bathy)) * 255);
        data[idx + 3] = 255;
      }
    }
    this.shoreTexture.needsUpdate = true;
  }
  async loadAssets(sim2) {
    this.bakeShoreTexture(sim2);
    const loader = new GLTFLoader();
    const [shipGltf, fortGltf, palmGltf, monsterGltf] = await Promise.all([
      loader.loadAsync("assets/models/ship.glb"),
      loader.loadAsync("assets/models/island_fort.glb"),
      loader.loadAsync("assets/models/palm_tree.glb"),
      loader.loadAsync("assets/models/sea_monster.glb")
    ]);
    for (let i = 0; i < 2; i++) {
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.38);
      clone.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material;
          if (mat && mat.name === "TeamFlag") {
            const tinted = mat.clone();
            tinted.color.setHex(TEAM_COLORS[i]);
            tinted.emissive.setHex(TEAM_COLORS[i]);
            tinted.emissiveIntensity = 0.25;
            child.material = tinted;
          } else if (mat && mat.name === "SailCloth") {
            const sailMat = mat.clone();
            sailMat.color.setHex(i === 0 ? 16773350 : 15267071);
            child.material = sailMat;
          }
        }
      });
      const ringGeo = new THREE3.RingGeometry(3.4, 4.1, 24);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE3.MeshBasicMaterial({
        color: TEAM_COLORS[i],
        transparent: true,
        opacity: 0.72,
        side: THREE3.DoubleSide
      });
      const ring = new THREE3.Mesh(ringGeo, ringMat);
      ring.position.y = 0.35;
      this.shipRoots[i].add(clone, ring);
    }
    const escortRingGeo = new THREE3.RingGeometry(2.5, 3.05, 24);
    escortRingGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_ESCORT_SHIPS * (2 + MAX_AI_CAPTAINS); i++) {
      const root = new THREE3.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.08);
      let flagMat = new THREE3.MeshStandardMaterial({ color: TEAM_COLORS[0], roughness: 0.5 });
      clone.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material;
          if (mat && mat.name === "TeamFlag") {
            flagMat = mat.clone();
            flagMat.color.setHex(TEAM_COLORS[0]);
            flagMat.emissive.setHex(TEAM_COLORS[0]);
            flagMat.emissiveIntensity = 0.32;
            child.material = flagMat;
          } else if (mat && mat.name === "SailCloth") {
            const sailMat = mat.clone();
            sailMat.color.setHex(16052456);
            child.material = sailMat;
          }
        }
      });
      const ringMat = new THREE3.MeshBasicMaterial({
        color: TEAM_COLORS[0],
        transparent: true,
        opacity: 0.65,
        side: THREE3.DoubleSide
      });
      const ring = new THREE3.Mesh(escortRingGeo, ringMat);
      ring.position.y = 0.34;
      root.add(clone, ring);
      root.visible = false;
      this.scene.add(root);
      this.escortVisuals.push({ root, flagMat, ringMat, lastOwner: -1 });
    }
    for (let i = 0; i < 12; i++) {
      const root = new THREE3.Group();
      const clone = shipGltf.scene.clone(true);
      let flagMat = new THREE3.MeshStandardMaterial({ color: TEAM_COLORS[-1], roughness: 0.5 });
      clone.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material;
          if (mat && mat.name === "TeamFlag") {
            flagMat = mat.clone();
            flagMat.color.setHex(TEAM_COLORS[-1]);
            flagMat.emissive.setHex(TEAM_COLORS[-1]);
            flagMat.emissiveIntensity = 0.28;
            child.material = flagMat;
          } else if (mat && mat.name === "SailCloth") {
            const sailMat = mat.clone();
            sailMat.color.setHex(15659766);
            child.material = sailMat;
          }
        }
      });
      root.add(clone);
      root.visible = false;
      this.scene.add(root);
      this.sinkingShipVisuals.push({ root, flagMat, lastOwner: -99 });
    }
    const lockOuterGeo = new THREE3.RingGeometry(4.5, 5.25, 32);
    lockOuterGeo.rotateX(-Math.PI / 2);
    const tickGeo = new THREE3.BoxGeometry(0.42, 0.16, 1.85);
    for (let i = 0; i < 2; i++) {
      const group = new THREE3.Group();
      const ring = new THREE3.Group();
      const reticleMat = new THREE3.MeshBasicMaterial({
        color: i === 0 ? 16739179 : 5546239,
        transparent: true,
        opacity: 0.9,
        side: THREE3.DoubleSide,
        depthWrite: false
      });
      const outerMesh = new THREE3.Mesh(lockOuterGeo, reticleMat);
      ring.add(outerMesh);
      const tickMat = new THREE3.MeshBasicMaterial({
        color: 16766287,
        transparent: true,
        opacity: 0.95,
        depthWrite: false
      });
      for (let t = 0; t < 4; t++) {
        const ang = t * Math.PI / 2;
        const tick = new THREE3.Mesh(tickGeo, tickMat);
        tick.position.set(Math.sin(ang) * 5.4, 0.05, Math.cos(ang) * 5.4);
        tick.rotation.y = ang;
        ring.add(tick);
      }
      ring.position.y = 0.52;
      group.add(ring);
      group.visible = false;
      this.scene.add(group);
      const linePositions = new Float32Array(6);
      const lineGeo = new THREE3.BufferGeometry();
      lineGeo.setAttribute("position", new THREE3.BufferAttribute(linePositions, 3));
      const lineMat = new THREE3.LineBasicMaterial({
        color: 16766287,
        transparent: true,
        opacity: 0.55
      });
      const line = new THREE3.Line(lineGeo, lineMat);
      line.frustumCulled = false;
      line.visible = false;
      this.scene.add(line);
      this.lockReticles.push({ group, ring, line, linePositions });
    }
    const biomeMaterials = {
      tropical: {
        sand: new THREE3.MeshStandardMaterial({ color: 15257486, roughness: 0.9 }),
        grass: new THREE3.MeshStandardMaterial({ color: 3902528, roughness: 0.85 }),
        rock: new THREE3.MeshStandardMaterial({ color: 7304314, roughness: 0.9 })
      },
      volcanic: {
        sand: new THREE3.MeshStandardMaterial({ color: 9404528, roughness: 0.92 }),
        grass: new THREE3.MeshStandardMaterial({ color: 5003599, roughness: 0.88 }),
        rock: new THREE3.MeshStandardMaterial({ color: 3883080, roughness: 0.92 })
      },
      emerald: {
        sand: new THREE3.MeshStandardMaterial({ color: 14865828, roughness: 0.88 }),
        grass: new THREE3.MeshStandardMaterial({ color: 2260307, roughness: 0.84 }),
        rock: new THREE3.MeshStandardMaterial({ color: 5926502, roughness: 0.9 })
      },
      coral: {
        sand: new THREE3.MeshStandardMaterial({ color: 15783602, roughness: 0.88 }),
        grass: new THREE3.MeshStandardMaterial({ color: 5806928, roughness: 0.85 }),
        rock: new THREE3.MeshStandardMaterial({ color: 13007982, roughness: 0.88 })
      },
      golden: {
        sand: new THREE3.MeshStandardMaterial({ color: 15716474, roughness: 0.88 }),
        grass: new THREE3.MeshStandardMaterial({ color: 8164920, roughness: 0.85 }),
        rock: new THREE3.MeshStandardMaterial({ color: 10256980, roughness: 0.9 })
      },
      misty: {
        sand: new THREE3.MeshStandardMaterial({ color: 12175309, roughness: 0.9 }),
        grass: new THREE3.MeshStandardMaterial({ color: 4549476, roughness: 0.86 }),
        rock: new THREE3.MeshStandardMaterial({ color: 7570832, roughness: 0.92 })
      }
    };
    for (const isl of sim2.islands) {
      const group = new THREE3.Group();
      group.position.set(isl.x, 0, isl.z);
      const mats = biomeMaterials[isl.biome];
      const beachGeo = new THREE3.CylinderGeometry(isl.radius * 0.86, isl.radius * 1.04, 1.4, 14);
      const beach = new THREE3.Mesh(beachGeo, mats.sand);
      beach.position.y = 0.35;
      beach.receiveShadow = true;
      group.add(beach);
      const hillHeight = isl.biome === "volcanic" ? 3 : isl.biome === "misty" ? 2.7 : 2.2;
      const hillGeo = new THREE3.CylinderGeometry(isl.radius * 0.54, isl.radius * 0.82, hillHeight, 12);
      const hill = new THREE3.Mesh(hillGeo, mats.grass);
      hill.position.y = 1.05 + hillHeight * 0.32;
      hill.receiveShadow = true;
      hill.castShadow = true;
      group.add(hill);
      const rockGeo = new THREE3.DodecahedronGeometry(isl.radius * (isl.biome === "volcanic" ? 0.28 : 0.22), 0);
      const rock = new THREE3.Mesh(rockGeo, mats.rock);
      rock.position.set(-isl.radius * 0.42, isl.biome === "volcanic" ? 2.9 : 2.3, isl.radius * 0.26);
      rock.scale.set(1.2, isl.biome === "volcanic" ? 1.35 : 0.85, 1);
      rock.castShadow = true;
      group.add(rock);
      const fort = fortGltf.scene.clone(true);
      fort.scale.setScalar(1.35);
      fort.position.set(
        Math.cos(isl.dockAngle) * (isl.radius * 0.56),
        0.55,
        Math.sin(isl.dockAngle) * (isl.radius * 0.56)
      );
      fort.rotation.y = Math.atan2(-Math.cos(isl.dockAngle), -Math.sin(isl.dockAngle));
      let flagMat = new THREE3.MeshStandardMaterial({ color: TEAM_COLORS[-1], roughness: 0.5 });
      fort.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const m = child.material;
          if (m && m.name === "FortFlag") {
            flagMat = m.clone();
            flagMat.color.setHex(TEAM_COLORS[isl.owner]);
            flagMat.emissive.setHex(TEAM_COLORS[isl.owner]);
            flagMat.emissiveIntensity = 0.25;
            child.material = flagMat;
          }
        }
      });
      group.add(fort);
      const palmCount = isl.biome === "volcanic" ? 2 : isl.radius >= 14 ? 5 : 4;
      for (let t = 0; t < palmCount; t++) {
        const a = isl.dockAngle + 1.2 + t * (Math.PI * 1.45 / palmCount);
        const r = isl.radius * (0.4 + t % 2 * 0.17);
        const palm = palmGltf.scene.clone(true);
        palm.scale.setScalar(0.92 + t % 3 * 0.16);
        palm.position.set(Math.cos(a) * r, isl.biome === "volcanic" ? 2.75 : 2.45, Math.sin(a) * r);
        palm.rotation.y = a * 1.7;
        palm.traverse((c) => {
          if (c instanceof THREE3.Mesh) c.castShadow = true;
        });
        group.add(palm);
      }
      const dockRingGeo = new THREE3.RingGeometry(4.2, 5.2, 28);
      dockRingGeo.rotateX(-Math.PI / 2);
      const dockRingMat = new THREE3.MeshBasicMaterial({
        color: TEAM_COLORS[isl.owner],
        transparent: true,
        opacity: 0.72,
        side: THREE3.DoubleSide
      });
      const dockRing = new THREE3.Mesh(dockRingGeo, dockRingMat);
      dockRing.position.set(isl.dockX - isl.x, 0.42, isl.dockZ - isl.z);
      group.add(dockRing);
      const crateGlow = new THREE3.Mesh(
        new THREE3.OctahedronGeometry(0.95, 0),
        this.goldMat
      );
      crateGlow.position.set(isl.dockX - isl.x, 2.5, isl.dockZ - isl.z);
      crateGlow.visible = false;
      group.add(crateGlow);
      this.scene.add(group);
      this.islandVisuals.push({
        group,
        flagMat,
        dockRingMat,
        crateGlow,
        lastOwner: isl.owner
      });
    }
    const treasureSandMat = new THREE3.MeshStandardMaterial({ color: 15913337, roughness: 0.82, metalness: 0.12 });
    const treasureStoneMat = new THREE3.MeshStandardMaterial({ color: 3885142, roughness: 0.88, metalness: 0.1 });
    const ruinMarbleMat = new THREE3.MeshStandardMaterial({ color: 13286560, roughness: 0.85, metalness: 0.05 });
    const chestWoodMat = new THREE3.MeshStandardMaterial({ color: 7027480, roughness: 0.72, metalness: 0.08 });
    const chestTrimMat = new THREE3.MeshStandardMaterial({
      color: 16041038,
      emissive: 9067264,
      emissiveIntensity: 0.35,
      roughness: 0.28,
      metalness: 0.88
    });
    for (const ti of sim2.treasureIslands) {
      const group = new THREE3.Group();
      group.position.set(ti.x, 0, ti.z);
      const beach = new THREE3.Mesh(
        new THREE3.CylinderGeometry(ti.radius * 0.84, ti.radius * 1.05, 1.35, 14),
        treasureSandMat
      );
      beach.position.y = 0.35;
      beach.receiveShadow = true;
      group.add(beach);
      const mound = new THREE3.Mesh(
        new THREE3.CylinderGeometry(ti.radius * 0.54, ti.radius * 0.78, 2.1, 12),
        treasureStoneMat
      );
      mound.position.y = 1.55;
      mound.castShadow = true;
      mound.receiveShadow = true;
      group.add(mound);
      const shoreGroup = new THREE3.Group();
      shoreGroup.rotation.y = Math.atan2(-Math.cos(ti.dockAngle), -Math.sin(ti.dockAngle));
      group.add(shoreGroup);
      const pillarGeo = new THREE3.CylinderGeometry(0.62, 0.78, 5.2, 8);
      const leftPillar = new THREE3.Mesh(pillarGeo, ruinMarbleMat);
      leftPillar.position.set(-2.6, 4.4, 2.2);
      leftPillar.castShadow = true;
      leftPillar.receiveShadow = true;
      shoreGroup.add(leftPillar);
      const rightPillar = new THREE3.Mesh(pillarGeo, ruinMarbleMat);
      rightPillar.position.set(2.6, 4.4, 2.2);
      rightPillar.castShadow = true;
      rightPillar.receiveShadow = true;
      shoreGroup.add(rightPillar);
      const lintel = new THREE3.Mesh(new THREE3.BoxGeometry(6.8, 1.05, 1.45), ruinMarbleMat);
      lintel.position.set(0, 7.1, 2.2);
      lintel.rotation.z = 0.04;
      lintel.castShadow = true;
      shoreGroup.add(lintel);
      const brokenColA = new THREE3.Mesh(new THREE3.CylinderGeometry(0.5, 0.6, 3, 8), ruinMarbleMat);
      brokenColA.position.set(-4.6, 3.2, 0.4);
      brokenColA.rotation.z = 0.14;
      brokenColA.castShadow = true;
      shoreGroup.add(brokenColA);
      const brokenColB = new THREE3.Mesh(new THREE3.CylinderGeometry(0.48, 0.58, 2.4, 8), ruinMarbleMat);
      brokenColB.position.set(4.5, 2.9, -0.4);
      brokenColB.rotation.z = -0.18;
      brokenColB.castShadow = true;
      shoreGroup.add(brokenColB);
      const pedestal = new THREE3.Mesh(new THREE3.CylinderGeometry(2.4, 2.9, 0.9, 8), ruinMarbleMat);
      pedestal.position.set(0, 2.55, -2.4);
      pedestal.receiveShadow = true;
      pedestal.castShadow = true;
      shoreGroup.add(pedestal);
      const chestRoot = new THREE3.Group();
      chestRoot.position.set(0, 3, -2.4);
      shoreGroup.add(chestRoot);
      const chestBase = new THREE3.Mesh(new THREE3.BoxGeometry(2.5, 1.35, 1.7), chestWoodMat);
      chestBase.position.y = 0.68;
      chestBase.castShadow = true;
      chestRoot.add(chestBase);
      const strapL = new THREE3.Mesh(new THREE3.BoxGeometry(0.24, 1.4, 1.78), chestTrimMat);
      strapL.position.set(-0.82, 0.68, 0);
      const strapR = new THREE3.Mesh(new THREE3.BoxGeometry(0.24, 1.4, 1.78), chestTrimMat);
      strapR.position.set(0.82, 0.68, 0);
      chestRoot.add(strapL, strapR);
      const chestGlowMat = new THREE3.MeshStandardMaterial({
        color: 16769126,
        emissive: 16757504,
        emissiveIntensity: 1.8,
        roughness: 0.2,
        metalness: 0.9
      });
      const goldPile = new THREE3.Mesh(new THREE3.BoxGeometry(2.15, 0.45, 1.35), chestGlowMat);
      goldPile.position.y = 1.25;
      chestRoot.add(goldPile);
      const lidPivot = new THREE3.Group();
      lidPivot.position.set(0, 1.35, 0.85);
      const lidMesh = new THREE3.Mesh(new THREE3.BoxGeometry(2.56, 0.58, 1.74), chestWoodMat);
      lidMesh.position.set(0, 0.28, -0.85);
      lidMesh.castShadow = true;
      const lidTrim = new THREE3.Mesh(new THREE3.BoxGeometry(2.62, 0.2, 0.34), chestTrimMat);
      lidTrim.position.set(0, 0.24, -1.68);
      lidPivot.add(lidMesh, lidTrim);
      chestRoot.add(lidPivot);
      const floatingGem = new THREE3.Mesh(new THREE3.OctahedronGeometry(0.9, 0), chestGlowMat);
      floatingGem.position.set(0, 5.4, -2.4);
      shoreGroup.add(floatingGem);
      const beamMat = new THREE3.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE3.AdditiveBlending,
        side: THREE3.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uIntensity: { value: 1 },
          uColor: { value: new THREE3.Color("#ffd66b") }
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uTime;
          uniform float uIntensity;
          uniform vec3 uColor;
          varying vec2 vUv;
          void main() {
            float fadeY = smoothstep(0.0, 0.14, vUv.y) * (1.0 - smoothstep(0.35, 1.0, vUv.y));
            float shimmer = 0.65 + 0.35 * sin(vUv.x * 18.84 + uTime * 2.4 + vUv.y * 6.0);
            float alpha = fadeY * shimmer * 0.28 * uIntensity;
            gl_FragColor = vec4(uColor, alpha);
          }
        `
      });
      const beam = new THREE3.Mesh(new THREE3.CylinderGeometry(1.1, 2.6, 15, 16, 1, true), beamMat);
      beam.position.set(0, 10.2, -2.4);
      shoreGroup.add(beam);
      const mistMat = new THREE3.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE3.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uOpacity: { value: 0.42 },
          uColor: { value: new THREE3.Color("#c8f4ff") },
          uGold: { value: new THREE3.Color("#ffe28a") }
        },
        vertexShader: `
          varying vec2 vPos;
          void main() {
            vPos = position.xy;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uTime;
          uniform float uOpacity;
          uniform vec3 uColor;
          uniform vec3 uGold;
          varying vec2 vPos;
          void main() {
            float r = length(vPos);
            float ang = atan(vPos.y, vPos.x);
            float wisp = 0.5 + 0.5 * sin(ang * 5.0 + uTime * 0.9 + sin(r * 0.45 - uTime * 0.7));
            float radial = smoothstep(10.0, 12.2, r) * (1.0 - smoothstep(14.5, 18.2, r));
            vec3 col = mix(uColor, uGold, wisp * 0.45);
            gl_FragColor = vec4(col, radial * (0.45 + 0.55 * wisp) * uOpacity);
          }
        `
      });
      const mistGeo = new THREE3.RingGeometry(ti.radius * 1.02, ti.radius * 1.86, 36);
      const mist = new THREE3.Mesh(mistGeo, mistMat);
      mist.rotation.x = -Math.PI / 2;
      mist.position.y = 0.52;
      group.add(mist);
      const dockRingGeo = new THREE3.RingGeometry(3.8, 4.9, 28);
      dockRingGeo.rotateX(-Math.PI / 2);
      const dockRingMat = new THREE3.MeshBasicMaterial({
        color: 16766287,
        transparent: true,
        opacity: 0.78,
        side: THREE3.DoubleSide
      });
      const dockRing = new THREE3.Mesh(dockRingGeo, dockRingMat);
      dockRing.position.set(0, 0.44, -(ti.radius + 3));
      shoreGroup.add(dockRing);
      for (let t = 0; t < 2; t++) {
        const palm = palmGltf.scene.clone(true);
        palm.scale.setScalar(0.85 + t * 0.14);
        palm.position.set(t === 0 ? -4.2 : 4.2, 2.35, 4);
        palm.rotation.y = t * 2.4;
        palm.traverse((c) => {
          if (c instanceof THREE3.Mesh) c.castShadow = true;
        });
        shoreGroup.add(palm);
      }
      this.scene.add(group);
      this.treasureVisuals.push({
        group,
        shoreGroup,
        lidPivot,
        chestGlowMat,
        dockRingMat,
        mistMat,
        beamMat,
        floatingGem,
        lidOpenAmt: 0
      });
    }
    const wakeGeo = new THREE3.RingGeometry(1.8, 6.2, 32);
    wakeGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MONSTER_HOMES.length; i++) {
      const home = MONSTER_HOMES[i];
      const root = new THREE3.Group();
      const clone = monsterGltf.scene.clone(true);
      clone.scale.setScalar(1.38);
      let head = null;
      const tentacles = [];
      clone.traverse((c) => {
        if (c instanceof THREE3.Mesh) {
          c.castShadow = true;
          c.receiveShadow = true;
        }
        if (c.name === "KrakenHead") {
          head = c;
        } else if (c.name.startsWith("Tentacle_") && !c.name.includes("Suckers")) {
          tentacles.push({
            obj: c,
            baseRx: c.rotation.x,
            baseRy: c.rotation.y,
            baseRz: c.rotation.z
          });
        }
      });
      const wakeMat = new THREE3.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE3.DoubleSide,
        uniforms: {
          uTime: { value: i * 1.3 }
        },
        vertexShader: `
          varying vec2 vPos;
          void main() {
            vPos = position.xz;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uTime;
          varying vec2 vPos;
          void main() {
            float r = length(vPos);
            float ang = atan(vPos.y, vPos.x);
            float swirl = 0.5 + 0.5 * sin(ang * 7.0 - uTime * 3.2 + r * 1.9);
            float ripple = 0.5 + 0.5 * sin(r * 3.4 - uTime * 4.5 + swirl * 2.0);
            float radial = smoothstep(1.8, 2.8, r) * (1.0 - smoothstep(4.2, 6.2, r));
            float foam = smoothstep(0.35, 0.85, ripple * 0.65 + swirl * 0.35);
            vec3 col = mix(vec3(0.18, 0.72, 0.78), vec3(0.88, 0.98, 1.0), foam);
            gl_FragColor = vec4(col, radial * (0.28 + 0.45 * foam));
          }
        `
      });
      const wakeMesh = new THREE3.Mesh(wakeGeo, wakeMat);
      wakeMesh.position.y = 0.55;
      root.add(clone, wakeMesh);
      root.position.set(home.x, 0, home.z);
      root.visible = i < sim2.monsters.length;
      this.scene.add(root);
      this.monsterVisuals.push({ root, head, tentacles, wakeMat });
    }
    const aiRingGeo = new THREE3.RingGeometry(3.2, 3.9, 24);
    aiRingGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_AI_CAPTAINS; i++) {
      const pal = AI_PALETTE[i % AI_PALETTE.length];
      const root = new THREE3.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.3);
      clone.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material;
          if (mat && mat.name === "TeamFlag") {
            const flagMat = mat.clone();
            flagMat.color.setHex(pal.hex);
            flagMat.emissive.setHex(pal.hex);
            flagMat.emissiveIntensity = 0.35;
            child.material = flagMat;
          } else if (mat && mat.name === "SailCloth") {
            const sailMat = mat.clone();
            sailMat.color.setHex(15659766);
            child.material = sailMat;
          }
        }
      });
      const ringMat = new THREE3.MeshBasicMaterial({
        color: pal.hex,
        transparent: true,
        opacity: 0.72,
        side: THREE3.DoubleSide
      });
      const ring = new THREE3.Mesh(aiRingGeo, ringMat);
      ring.position.y = 0.35;
      root.add(clone, ring);
      root.visible = i < sim2.aiCaptains.length;
      this.scene.add(root);
      this.aiShipRoots.push(root);
    }
    const merchantRingGeo = new THREE3.RingGeometry(3.2, 4, 24);
    merchantRingGeo.rotateX(-Math.PI / 2);
    const merchantRingMat = new THREE3.MeshBasicMaterial({
      color: 16766287,
      transparent: true,
      opacity: 0.72,
      side: THREE3.DoubleSide
    });
    for (const ms of sim2.merchants) {
      const root = new THREE3.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.22);
      clone.traverse((child) => {
        if (child instanceof THREE3.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material;
          if (mat && mat.name === "TeamFlag") {
            const flagMat = mat.clone();
            flagMat.color.setHex(3066993);
            flagMat.emissive.setHex(1752220);
            flagMat.emissiveIntensity = 0.38;
            child.material = flagMat;
          } else if (mat && mat.name === "SailCloth") {
            const sailMat = mat.clone();
            sailMat.color.setHex(16773572);
            child.material = sailMat;
          }
        }
      });
      const ring = new THREE3.Mesh(merchantRingGeo, merchantRingMat);
      ring.position.y = 0.35;
      root.add(clone, ring);
      root.position.set(ms.x, 0, ms.z);
      root.rotation.y = ms.yaw;
      this.scene.add(root);
      this.merchantRoots.push(root);
    }
    const puffGeo = new THREE3.SphereGeometry(1, 16, 12);
    const arrowShape = new THREE3.ConeGeometry(2.4, 7.5, 4);
    arrowShape.rotateX(Math.PI / 2);
    for (let si = 0; si < MAX_STORMS; si++) {
      const s = STORM_DEFS[si];
      const group = new THREE3.Group();
      group.position.set(s.orbitCenterX, 0, s.orbitCenterZ);
      group.visible = si < sim2.storms.length;
      const ringMat = new THREE3.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE3.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uIntensity: { value: 0.85 },
          uFlash: { value: 0 }
        },
        vertexShader: `
          varying vec2 vUv;
          varying vec2 vPos;
          void main() {
            vUv = uv;
            vPos = position.xy;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uTime;
          uniform float uIntensity;
          uniform float uFlash;
          varying vec2 vUv;
          varying vec2 vPos;
          void main() {
            float r = length(vPos);
            float ang = atan(vPos.y, vPos.x);
            // Crisp outer storm perimeter dashes
            float outerBand = smoothstep(0.86, 0.92, r) * (1.0 - smoothstep(0.96, 1.0, r));
            float dashes = 0.55 + 0.45 * sin(ang * 18.0 - uTime * 2.8);

            // Multiple concentric choppy wave rings surging outward/inward inside storm
            float waveA = sin(r * 26.0 - uTime * 4.4 + sin(ang * 5.0 + uTime * 1.4) * 1.3);
            float waveB = sin(r * 17.0 - uTime * 3.1 - ang * 4.0);
            float chopRings = smoothstep(0.45, 0.92, waveA * 0.62 + waveB * 0.38);

            // Swirling storm vortex foam bands
            float swirl = 0.5 + 0.5 * sin(ang * 6.0 + r * 11.0 - uTime * 3.5);
            float innerMask = smoothstep(0.10, 0.30, r) * (1.0 - smoothstep(0.78, 0.96, r));

            float alpha = (
              outerBand * (0.48 + 0.52 * dashes) * 0.85 +
              innerMask * chopRings * 0.44 +
              innerMask * swirl * 0.22
            ) * uIntensity;

            vec3 stormTeal = vec3(0.38, 0.72, 0.92);
            vec3 foamWhite = vec3(0.84, 0.95, 1.0);
            vec3 col = mix(stormTeal, foamWhite, clamp(chopRings * 0.68 + outerBand * 0.30 + uFlash * 0.85, 0.0, 1.0));
            gl_FragColor = vec4(col, clamp(alpha + uFlash * 0.20 * innerMask, 0.0, 0.90));
          }
        `
      });
      const ringMesh = new THREE3.Mesh(new THREE3.RingGeometry(0.1, 1, 56), ringMat);
      ringMesh.rotation.x = -Math.PI / 2;
      ringMesh.scale.setScalar(s.radius);
      ringMesh.position.y = 0.62;
      group.add(ringMesh);
      const windArrowMat = new THREE3.MeshBasicMaterial({
        color: 9167615,
        transparent: true,
        opacity: 0.24,
        depthWrite: false
      });
      const windArrow = new THREE3.Mesh(arrowShape, windArrowMat);
      windArrow.position.y = 1.65;
      windArrow.scale.set(1.1, 0.25, 1.2);
      group.add(windArrow);
      const cloudGroup = new THREE3.Group();
      const upperCloudGroup = new THREE3.Group();
      const cloudBaseMat = new THREE3.MeshStandardMaterial({
        color: 1977156,
        emissive: 3889533,
        emissiveIntensity: 0.16,
        roughness: 0.96,
        metalness: 0.04,
        transparent: true,
        opacity: 0.76
      });
      const cloudTopMat = new THREE3.MeshStandardMaterial({
        color: 3690096,
        emissive: 7576519,
        emissiveIntensity: 0.18,
        roughness: 0.92,
        metalness: 0.04,
        transparent: true,
        opacity: 0.64
      });
      const addCloudCluster = (target, mat, cx, cy, cz, baseRad, seed) => {
        const puffs = [
          [0, 0, 0, baseRad, 0.92],
          [baseRad * 0.72, -baseRad * 0.14, baseRad * 0.28, baseRad * 0.78, 0.86],
          [-baseRad * 0.68, -baseRad * 0.1, -baseRad * 0.25, baseRad * 0.82, 0.88],
          [baseRad * 0.18, baseRad * 0.42, -baseRad * 0.45, baseRad * 0.68, 1.05],
          [-baseRad * 0.25, baseRad * 0.36, baseRad * 0.52, baseRad * 0.64, 0.98]
        ];
        const rotY = seed * 1.73;
        const cosR = Math.cos(rotY);
        const sinR = Math.sin(rotY);
        for (let p = 0; p < puffs.length; p++) {
          const [ox, oy, oz, rad, yStretch] = puffs[p];
          const rx = ox * cosR - oz * sinR;
          const rz = ox * sinR + oz * cosR;
          const m = new THREE3.Mesh(puffGeo, mat);
          m.position.set(cx + rx, cy + oy, cz + rz);
          m.scale.set(rad * 1.08, rad * yStretch, rad * 1.02);
          m.rotation.set(seed * 0.4 + p, rotY + p * 0.6, 0);
          target.add(m);
        }
      };
      const baseClusterCount = 12;
      for (let c = 0; c < baseClusterCount; c++) {
        const ang = c / baseClusterCount * Math.PI * 2 + si * 0.4;
        const dist = s.radius * (c % 3 === 0 ? 0.5 : c % 3 === 1 ? 0.7 : 0.88);
        const rad = 4.6 + c % 3 * 1.05;
        addCloudCluster(
          cloudGroup,
          cloudBaseMat,
          Math.cos(ang) * dist,
          17.5 + c % 3 * 1.8,
          Math.sin(ang) * dist,
          rad,
          c + si * 7
        );
      }
      const topClusterCount = 9;
      for (let c = 0; c < topClusterCount; c++) {
        const ang = c / topClusterCount * Math.PI * 2 + 0.35 + si * 0.5;
        const dist = s.radius * (c % 2 === 0 ? 0.46 : 0.72);
        const rad = 4.2 + (c + 1) % 3 * 0.95;
        addCloudCluster(
          upperCloudGroup,
          cloudTopMat,
          Math.cos(ang) * dist,
          22.2 + c % 2 * 1.8,
          Math.sin(ang) * dist,
          rad,
          c + 31 + si * 5
        );
      }
      group.add(cloudGroup, upperCloudGroup);
      const rainGroup = new THREE3.Group();
      const dropCount = 420;
      const rainPositions = new Float32Array(dropCount * 6);
      const rainSeeds = new Float32Array(dropCount * 2);
      for (let r = 0; r < dropCount; r++) {
        const ang = Math.random() * Math.PI * 2;
        const rad = Math.sqrt(Math.random()) * (s.radius * 0.94);
        const rx = Math.cos(ang) * rad;
        const rz = Math.sin(ang) * rad;
        const seed = Math.random();
        const streakLen = 2.6 + Math.random() * 1.6;
        rainPositions[r * 6 + 0] = rx;
        rainPositions[r * 6 + 1] = streakLen;
        rainPositions[r * 6 + 2] = rz;
        rainPositions[r * 6 + 3] = rx + 0.35;
        rainPositions[r * 6 + 4] = 0;
        rainPositions[r * 6 + 5] = rz + 1.55;
        rainSeeds[r * 2 + 0] = seed;
        rainSeeds[r * 2 + 1] = seed;
      }
      const rainGeo = new THREE3.BufferGeometry();
      rainGeo.setAttribute("position", new THREE3.BufferAttribute(rainPositions, 3));
      rainGeo.setAttribute("aSeed", new THREE3.BufferAttribute(rainSeeds, 1));
      const rainMat = new THREE3.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          uTime: { value: 0 },
          uOpacity: { value: 0.62 }
        },
        vertexShader: `
          attribute float aSeed;
          uniform float uTime;
          varying float vFade;
          void main() {
            float speed = 1.65 + fract(aSeed * 7.3) * 0.75;
            float cycle = fract(aSeed + uTime * speed);
            vec3 pos = position;
            pos.y += (1.0 - cycle) * 24.0;
            pos.z += cycle * 4.5;
            vFade = smoothstep(0.0, 0.10, cycle) * (1.0 - smoothstep(0.84, 1.0, cycle));
            gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uOpacity;
          varying float vFade;
          void main() {
            gl_FragColor = vec4(0.82, 0.94, 1.0, vFade * uOpacity);
          }
        `
      });
      const rainLines = new THREE3.LineSegments(rainGeo, rainMat);
      rainLines.frustumCulled = false;
      rainGroup.add(rainLines);
      group.add(rainGroup);
      const boltGroup = new THREE3.Group();
      const boltMat = new THREE3.LineBasicMaterial({
        color: 15137023,
        transparent: true,
        opacity: 0
      });
      for (let b = 0; b < 2; b++) {
        const bx = (b === 0 ? -0.25 : 0.28) * s.radius;
        const bz = (b === 0 ? 0.18 : -0.22) * s.radius;
        const pts = [
          new THREE3.Vector3(bx, 24, bz),
          new THREE3.Vector3(bx + 2.4, 18, bz - 1.2),
          new THREE3.Vector3(bx - 1.8, 12.2, bz + 1.5),
          new THREE3.Vector3(bx + 2.1, 6.4, bz - 0.8),
          new THREE3.Vector3(bx - 0.5, 0.5, bz + 0.6)
        ];
        const boltGeo = new THREE3.BufferGeometry().setFromPoints(pts);
        boltGroup.add(new THREE3.Line(boltGeo, boltMat));
      }
      group.add(boltGroup);
      this.scene.add(group);
      this.stormVisuals.push({
        group,
        cloudGroup,
        upperCloudGroup,
        cloudBaseMat,
        cloudTopMat,
        ringMat,
        rainGroup,
        rainMat,
        boltGroup,
        boltMat,
        windArrow
      });
    }
  }
  spawnEventVfx(ev) {
    if (ev.type === "cannon") {
      this.burstParticles(ev.x, 2.4, ev.z, 7, this.smokeGeo, this.smokeMat, 5, 2.2, 0.7);
      if (ev.tx !== void 0 && ev.tz !== void 0) {
        this.launchCannonball(ev.x, 2.2, ev.z, ev.tx, ev.tz);
      }
    } else if (ev.type === "cannon_hit" || ev.type === "splash") {
      this.burstParticles(ev.x, 1.4, ev.z, 10, this.sparkGeo, this.splashMat, 8.5, 9.5, 0.85);
    } else if (ev.type === "territory_shift" || ev.type === "coin") {
      this.burstParticles(ev.x, 3.2, ev.z, 18, this.sparkGeo, this.goldMat, 11.5, 11, 1.15);
    } else if (ev.type === "trade") {
      this.burstParticles(ev.x, 2.8, ev.z, 16, this.sparkGeo, this.goldMat, 9.5, 9.5, 1.05);
      this.burstParticles(ev.x, 3.2, ev.z, 6, this.sparkGeo, this.mysticMat, 7, 6.5, 0.9);
    } else if (ev.type === "treasure_discover") {
      this.burstParticles(ev.x, 3.8, ev.z, 14, this.sparkGeo, this.mysticMat, 9.5, 6.5, 1.25);
    } else if (ev.type === "treasure_claim") {
      this.burstParticles(ev.x, 3.4, ev.z, 34, this.sparkGeo, this.goldMat, 14.5, 10.5, 1.45);
      this.burstParticles(ev.x, 4, ev.z, 12, this.sparkGeo, this.mysticMat, 11, 7, 1.3);
    } else if (ev.type === "capture") {
      this.burstParticles(ev.x, 3.2, ev.z, 26, this.sparkGeo, this.goldMat, 12.5, 10, 1.35);
      this.burstParticles(ev.x, 3.6, ev.z, 12, this.sparkGeo, this.mysticMat, 9.5, 7.5, 1.15);
    } else if (ev.type === "repair") {
      this.burstParticles(ev.x, 2.2, ev.z, 6, this.sparkGeo, this.woodMat, 5.5, 8, 0.65);
    } else if (ev.type === "monster") {
      this.burstParticles(ev.x, 2, ev.z, 12, this.sparkGeo, this.splashMat, 10, 9, 0.9);
    }
  }
  launchCannonball(x, y, z, tx, tz) {
    const slot = this.cannonballs.find((b) => b.life <= 0);
    if (!slot) return;
    const dist = Math.hypot(tx - x, tz - z);
    const flight = Math.max(0.16, Math.min(0.35, dist / 95));
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.vx = (tx - x) / flight;
    slot.vz = (tz - z) / flight;
    slot.vy = 12 * flight;
    slot.life = flight;
    slot.mesh.position.set(x, y, z);
    slot.mesh.visible = true;
  }
  burstParticles(x, y, z, count, geo, mat, speed, gravity, life) {
    let spawned = 0;
    for (const p of this.particles) {
      if (p.life > 0) continue;
      const ang = Math.random() * Math.PI * 2;
      const spd = speed * (0.45 + Math.random() * 0.7);
      p.mesh.geometry = geo;
      p.mesh.material = mat;
      p.mesh.position.set(x, y, z);
      p.vx = Math.cos(ang) * spd;
      p.vz = Math.sin(ang) * spd;
      p.vy = speed * (0.45 + Math.random() * 0.55);
      p.life = life * (0.7 + Math.random() * 0.5);
      p.maxLife = p.life;
      p.gravity = gravity;
      p.scale0 = 0.75 + Math.random() * 0.6;
      p.mesh.scale.setScalar(p.scale0);
      p.mesh.visible = true;
      spawned++;
      if (spawned >= count) break;
    }
  }
  syncAndUpdate(sim2, dt) {
    this.elapsed += dt;
    this.oceanMat.uniforms.uTime.value = this.elapsed;
    this.oceanMat.uniforms.uSwellIntensity.value = sim2.swellIntensity;
    this.oceanMat.uniforms.uSwellDir.value.set(
      Math.cos(sim2.swellAngle),
      Math.sin(sim2.swellAngle)
    );
    const stormUniforms = this.oceanMat.uniforms.uStorms.value;
    for (let i = 0; i < MAX_STORMS; i++) {
      const s = sim2.storms[i];
      if (s) {
        stormUniforms[i].set(s.x, s.z, s.radius, s.intensity);
      } else {
        stormUniforms[i].set(0, 0, 1, 0);
      }
    }
    for (let i = 0; i < this.stormVisuals.length; i++) {
      const vis = this.stormVisuals[i];
      const s = sim2.storms[i];
      if (!s) {
        vis.group.visible = false;
        continue;
      }
      vis.group.visible = true;
      vis.group.position.set(s.x, 0, s.z);
      vis.cloudGroup.rotation.y = this.elapsed * (0.2 + i * 0.03);
      vis.cloudGroup.position.y = Math.sin(this.elapsed * 0.9 + i) * 0.7;
      vis.upperCloudGroup.rotation.y = -this.elapsed * (0.14 + i * 0.025);
      vis.upperCloudGroup.position.y = Math.cos(this.elapsed * 0.75 + i * 1.4) * 0.9;
      vis.ringMat.uniforms.uTime.value = this.elapsed + i * 1.3;
      vis.ringMat.uniforms.uIntensity.value = s.intensity;
      vis.ringMat.uniforms.uFlash.value = s.lightningFlash;
      const windRot = Math.atan2(Math.cos(s.windAngle), Math.sin(s.windAngle));
      vis.rainGroup.rotation.y = windRot;
      vis.rainMat.uniforms.uTime.value = this.elapsed + i * 0.7;
      vis.rainMat.uniforms.uOpacity.value = 0.5 + s.intensity * 0.28;
      vis.cloudBaseMat.emissiveIntensity = 0.14 + s.lightningFlash * 1.55;
      vis.cloudTopMat.emissiveIntensity = 0.16 + s.lightningFlash * 1.95;
      vis.boltMat.opacity = s.lightningFlash > 0.15 ? Math.min(1, s.lightningFlash * 1.35) : 0;
      vis.boltGroup.rotation.y = Math.floor(this.elapsed * 2.5 + i * 3) * 1.37;
      vis.windArrow.rotation.y = windRot;
    }
    this.shipRoots[0].visible = true;
    this.shipRoots[1].visible = sim2.playerCount === 2;
    for (let i = 0; i < sim2.playerCount; i++) {
      const p = sim2.players[i];
      const root = this.shipRoots[i];
      const calmBob = Math.sin(this.elapsed * 2.6 + i * 1.9) * 0.18;
      root.rotation.order = "YXZ";
      if (p.sinking) {
        const t = Math.min(1, p.sinking.elapsed / p.sinking.duration);
        const easeIn = t * t;
        root.position.set(p.x, calmBob - easeIn * 5.6, p.z);
        root.rotation.y = p.yaw + p.sinking.rollDir * easeIn * 0.35;
        root.rotation.z = p.sinking.rollDir * easeIn * 1.28;
        root.rotation.x = easeIn * 0.48;
      } else {
        root.position.set(p.x, calmBob + p.waveHeave, p.z);
        root.rotation.y = p.yaw;
        root.rotation.z = p.waveRoll + Math.sin(this.elapsed * 2.1 + i) * 0.04;
        root.rotation.x = Math.min(0.12, p.speed * 32e-4) + p.wavePitch;
      }
    }
    for (let i = 0; i < this.sinkingShipVisuals.length; i++) {
      const vis = this.sinkingShipVisuals[i];
      const s = sim2.sinkingShips[i];
      if (!s) {
        vis.root.visible = false;
        continue;
      }
      vis.root.visible = true;
      if (vis.lastOwner !== s.ownerId) {
        vis.lastOwner = s.ownerId;
        const hex = getOwnerColorHex(s.ownerId);
        vis.flagMat.color.setHex(hex);
        vis.flagMat.emissive.setHex(hex);
      }
      const t = Math.min(1, s.elapsed / s.duration);
      const easeIn = t * t;
      vis.root.scale.setScalar(s.scale);
      vis.root.position.set(s.x, -easeIn * 5.6, s.z);
      vis.root.rotation.order = "YXZ";
      vis.root.rotation.y = s.yaw + s.rollDir * easeIn * 0.35;
      vis.root.rotation.z = s.rollDir * easeIn * 1.28;
      vis.root.rotation.x = easeIn * 0.48;
    }
    const activeEscorts = sim2.escorts.filter((e) => e.hp > 0);
    for (let i = 0; i < this.escortVisuals.length; i++) {
      const vis = this.escortVisuals[i];
      const esc = activeEscorts[i];
      if (!esc) {
        vis.root.visible = false;
        continue;
      }
      vis.root.visible = true;
      if (vis.lastOwner !== esc.ownerId) {
        vis.lastOwner = esc.ownerId;
        const hex = getOwnerColorHex(esc.ownerId);
        vis.flagMat.color.setHex(hex);
        vis.flagMat.emissive.setHex(hex);
        vis.ringMat.color.setHex(hex);
      }
      const calmBob = Math.sin(this.elapsed * 2.5 + esc.id * 1.5) * 0.16;
      vis.root.position.set(esc.x, calmBob + esc.waveHeave, esc.z);
      vis.root.rotation.order = "YXZ";
      vis.root.rotation.y = esc.yaw;
      vis.root.rotation.z = esc.waveRoll + Math.sin(this.elapsed * 2 + esc.id) * 0.04;
      vis.root.rotation.x = Math.min(0.1, esc.speed * 32e-4) + esc.wavePitch;
    }
    for (let i = 0; i < this.lockReticles.length; i++) {
      const ret = this.lockReticles[i];
      if (sim2.screen !== "playing" || i >= sim2.playerCount) {
        ret.group.visible = false;
        ret.line.visible = false;
        continue;
      }
      const p = sim2.players[i];
      const info = sim2.getLockedTargetInfo(p);
      if (!info) {
        ret.group.visible = false;
        ret.line.visible = false;
        continue;
      }
      ret.group.visible = true;
      ret.group.position.set(info.x, 0, info.z);
      ret.ring.rotation.y = this.elapsed * 1.8;
      const pulse = 1 + Math.sin(this.elapsed * 6) * 0.08;
      ret.ring.scale.setScalar(pulse);
      ret.line.visible = true;
      ret.linePositions[0] = p.x;
      ret.linePositions[1] = 1.4;
      ret.linePositions[2] = p.z;
      ret.linePositions[3] = info.x;
      ret.linePositions[4] = 1.4;
      ret.linePositions[5] = info.z;
      ret.line.geometry.attributes.position.needsUpdate = true;
    }
    for (let i = 0; i < this.aiShipRoots.length; i++) {
      const root = this.aiShipRoots[i];
      const ai = sim2.aiCaptains[i];
      if (!ai || ai.respawnTimer > 0) {
        root.visible = false;
        continue;
      }
      root.visible = true;
      const calmBob = Math.sin(this.elapsed * 2.4 + i * 1.2) * 0.17;
      root.position.set(ai.x, calmBob + ai.waveHeave, ai.z);
      root.rotation.order = "YXZ";
      root.rotation.y = ai.yaw;
      root.rotation.z = ai.waveRoll + Math.sin(this.elapsed * 2 + i) * 0.04;
      root.rotation.x = Math.min(0.1, ai.speed * 3e-3) + ai.wavePitch;
    }
    for (let i = 0; i < sim2.merchants.length; i++) {
      const ms = sim2.merchants[i];
      const root = this.merchantRoots[i];
      if (!root) continue;
      const calmBob = Math.sin(this.elapsed * 2.3 + i * 1.4) * 0.16;
      root.position.set(ms.x, calmBob + ms.waveHeave, ms.z);
      root.rotation.order = "YXZ";
      root.rotation.y = ms.yaw;
      root.rotation.z = ms.waveRoll + Math.sin(this.elapsed * 1.9 + i) * 0.035;
      root.rotation.x = (ms.dwellTimer > 0 ? 0 : 0.035) + ms.wavePitch;
    }
    for (let i = 0; i < sim2.islands.length; i++) {
      const isl = sim2.islands[i];
      const vis = this.islandVisuals[i];
      if (!vis) continue;
      if (vis.lastOwner !== isl.owner) {
        vis.lastOwner = isl.owner;
        const hex = getOwnerColorHex(isl.owner);
        vis.flagMat.color.setHex(hex);
        vis.flagMat.emissive.setHex(hex);
        vis.dockRingMat.color.setHex(hex);
      }
      if (isl.underRaidBy !== null) {
        vis.dockRingMat.opacity = 0.45 + 0.5 * Math.abs(Math.sin(this.elapsed * 8));
      } else {
        vis.dockRingMat.opacity = 0.68;
      }
      const hasLoot = isl.storedFood + isl.storedDrinks + isl.storedSupplies >= 18 || isl.droppedWeapons > 0;
      vis.crateGlow.visible = hasLoot;
      if (hasLoot) {
        vis.crateGlow.rotation.y = this.elapsed * 2.2;
        vis.crateGlow.position.y = 2.4 + Math.sin(this.elapsed * 3.5 + i) * 0.35;
      }
    }
    for (let i = 0; i < sim2.treasureIslands.length; i++) {
      const ti = sim2.treasureIslands[i];
      const vis = this.treasureVisuals[i];
      if (!vis) continue;
      vis.group.position.set(ti.x, 0, ti.z);
      vis.shoreGroup.rotation.y = Math.atan2(-Math.cos(ti.dockAngle), -Math.sin(ti.dockAngle));
      vis.mistMat.uniforms.uTime.value = this.elapsed + i * 1.7;
      vis.beamMat.uniforms.uTime.value = this.elapsed + i * 2.1;
      const targetOpen = ti.looted ? 1 : 0;
      vis.lidOpenAmt += (targetOpen - vis.lidOpenAmt) * Math.min(1, dt * 5);
      vis.lidPivot.rotation.x = vis.lidOpenAmt * 1.15;
      if (ti.looted) {
        vis.beamMat.uniforms.uIntensity.value = Math.max(0, vis.beamMat.uniforms.uIntensity.value - dt * 1.8);
        vis.mistMat.uniforms.uOpacity.value = 0.14;
        vis.chestGlowMat.emissiveIntensity = 0.08;
        vis.chestGlowMat.color.setHex(7170142);
        vis.dockRingMat.color.setHex(7107965);
        vis.dockRingMat.opacity = 0.32;
        vis.floatingGem.visible = false;
      } else {
        const pulse = 0.5 + 0.5 * Math.sin(this.elapsed * 3.8 + i);
        vis.beamMat.uniforms.uIntensity.value = 0.8 + pulse * 0.35;
        vis.mistMat.uniforms.uOpacity.value = 0.42;
        vis.chestGlowMat.emissiveIntensity = 1.45 + pulse * 0.7;
        vis.chestGlowMat.color.setHex(16769126);
        vis.dockRingMat.color.setHex(16766287);
        vis.dockRingMat.opacity = 0.55 + pulse * 0.35;
        vis.floatingGem.visible = true;
        vis.floatingGem.rotation.y = this.elapsed * 2.4 + i;
        vis.floatingGem.position.y = 5.4 + Math.sin(this.elapsed * 3 + i) * 0.42;
      }
    }
    for (let i = 0; i < this.monsterVisuals.length; i++) {
      const vis = this.monsterVisuals[i];
      const m = sim2.monsters[i];
      if (!m || m.hp <= 0) {
        vis.root.visible = false;
        continue;
      }
      vis.root.visible = true;
      const surge = Math.sin(m.bobPhase) * 0.48;
      vis.root.position.set(m.x, -0.45 + surge, m.z);
      vis.root.rotation.y = m.yaw;
      const thrash = m.attackCooldown > 1.3 ? 1.85 : 1;
      vis.wakeMat.uniforms.uTime.value = this.elapsed * thrash + i * 1.3;
      if (vis.head) {
        vis.head.rotation.x = Math.sin(m.bobPhase * 1.15) * 0.14 * thrash;
        vis.head.rotation.z = Math.cos(m.bobPhase * 0.85) * 0.09;
      }
      for (let t = 0; t < vis.tentacles.length; t++) {
        const tent = vis.tentacles[t];
        const phase = m.bobPhase * 1.45 * thrash + t * 0.85;
        const sideSign = t % 2 === 0 ? 1 : -1;
        tent.obj.rotation.x = tent.baseRx + Math.sin(phase) * 0.28 * thrash;
        tent.obj.rotation.z = tent.baseRz + Math.cos(phase * 0.9) * 0.22 * sideSign;
        tent.obj.rotation.y = tent.baseRy + Math.sin(phase * 0.7) * 0.16 * sideSign;
      }
    }
    for (const b of this.cannonballs) {
      if (b.life <= 0) continue;
      b.life -= dt;
      b.vy -= 24 * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      b.mesh.position.set(b.x, b.y, b.z);
      if (b.life <= 0) {
        b.mesh.visible = false;
      }
    }
    for (const p of this.particles) {
      if (p.life <= 0) continue;
      p.life -= dt;
      p.vy -= p.gravity * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.mesh.rotation.x += dt * 4;
      p.mesh.rotation.y += dt * 5;
      const frac = Math.max(0.01, p.life / p.maxLife);
      p.mesh.scale.setScalar(p.scale0 * frac);
      if (p.life <= 0) {
        p.mesh.visible = false;
      }
    }
    if (sim2.screen === "title") {
      const a = this.elapsed * 0.12;
      this.titleCamera.position.set(Math.cos(a) * 245, 115, Math.sin(a) * 245);
      this.titleCamera.lookAt(0, 2, 0);
    } else {
      for (let i = 0; i < sim2.playerCount; i++) {
        const p = sim2.players[i];
        const cam = this.cameras[i];
        const shakeX = p.shake > 0 ? (Math.random() - 0.5) * p.shake * 2.2 : 0;
        const shakeZ = p.shake > 0 ? (Math.random() - 0.5) * p.shake * 2.2 : 0;
        const leadX = -Math.sin(p.yaw) * p.speed * 0.22;
        const leadZ = -Math.cos(p.yaw) * p.speed * 0.22;
        const desiredX = p.x + leadX + shakeX;
        const desiredZ = p.z + leadZ + 28 + shakeZ;
        cam.position.x += (desiredX - cam.position.x) * Math.min(1, dt * 6.5);
        cam.position.y += (39 - cam.position.y) * Math.min(1, dt * 6.5);
        cam.position.z += (desiredZ - cam.position.z) * Math.min(1, dt * 6.5);
        cam.lookAt(p.x + leadX * 0.6 + shakeX * 0.4, 1, p.z + leadZ * 0.6 + shakeZ * 0.4);
      }
    }
  }
  applyViewportFog(stormIntensity, swellIntensity) {
    const fog = this.scene.fog;
    if (!(fog instanceof THREE3.FogExp2)) return;
    const t = Math.min(1, stormIntensity * 0.92 + swellIntensity * 0.16);
    this.tmpFogColor.copy(this.calmFogColor).lerp(this.stormFogColor, t);
    fog.color.copy(this.tmpFogColor);
    fog.density = 125e-5 + stormIntensity * 54e-4 + swellIntensity * 55e-5;
    this.oceanMat.uniforms.uFogColor.value.copy(fog.color);
    this.oceanMat.uniforms.uFogDensity.value = fog.density;
  }
  render(renderer2, sim2, width2, height2) {
    if (sim2.screen === "title") {
      this.applyViewportFog(0, 0);
      renderer2.setScissorTest(false);
      renderer2.setViewport(0, 0, width2, height2);
      this.titleCamera.aspect = width2 / Math.max(1, height2);
      this.titleCamera.updateProjectionMatrix();
      renderer2.render(this.scene, this.titleCamera);
      return;
    }
    if (sim2.playerCount === 1) {
      this.applyViewportFog(sim2.players[0].inStormIntensity, sim2.swellIntensity);
      renderer2.setScissorTest(false);
      renderer2.setViewport(0, 0, width2, height2);
      this.cameras[0].aspect = width2 / Math.max(1, height2);
      this.cameras[0].updateProjectionMatrix();
      renderer2.render(this.scene, this.cameras[0]);
      return;
    }
    const halfW = Math.floor(width2 * 0.5);
    const rightW = width2 - halfW;
    renderer2.setScissorTest(true);
    this.applyViewportFog(sim2.players[0].inStormIntensity, sim2.swellIntensity);
    renderer2.setViewport(0, 0, halfW, height2);
    renderer2.setScissor(0, 0, halfW, height2);
    this.cameras[0].aspect = halfW / Math.max(1, height2);
    this.cameras[0].updateProjectionMatrix();
    renderer2.render(this.scene, this.cameras[0]);
    this.applyViewportFog(sim2.players[1].inStormIntensity, sim2.swellIntensity);
    renderer2.setViewport(halfW, 0, rightW, height2);
    renderer2.setScissor(halfW, 0, rightW, height2);
    this.cameras[1].aspect = rightW / Math.max(1, height2);
    this.cameras[1].updateProjectionMatrix();
    renderer2.render(this.scene, this.cameras[1]);
    renderer2.setScissorTest(false);
  }
};

// src/main.ts
var canvas = document.getElementById("game-canvas");
var renderer = new THREE4.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE4.SRGBColorSpace;
renderer.toneMapping = THREE4.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE4.PCFShadowMap;
var sim = new GameSimulation();
var world = new GameWorld();
var audio = createAudio({ bgmVolume: 0.38, sfxVolume: 0.65, defaultSfxMinGapMs: 70 });
var audioUnlocked = false;
var audioLoaded = false;
var paused = false;
var width = window.innerWidth;
var height = window.innerHeight;
function resize() {
  width = Math.max(1, window.innerWidth);
  height = Math.max(1, window.innerHeight);
  renderer.setSize(width, height, false);
}
window.addEventListener("resize", resize);
resize();
canvas.addEventListener("webglcontextlost", (e) => {
  e.preventDefault();
  paused = true;
});
canvas.addEventListener("webglcontextrestored", () => {
  paused = false;
});
function unlockAndStartMusic() {
  if (!audioUnlocked) {
    audioUnlocked = true;
    audio.unlock();
  }
  if (audioLoaded && !audio.isMuted()) {
    audio.playBgm("bgm", { loop: true, volume: 0.36, fadeMs: 600 });
  }
}
function playEventAudio(ev) {
  if (!audioUnlocked || !audioLoaded) return;
  let distAtten = 1;
  if (ev.playerId === void 0 && (ev.type === "cannon" || ev.type === "cannon_hit" || ev.type === "brawl" || ev.type === "splash")) {
    const d0 = Math.hypot(sim.players[0].x - ev.x, sim.players[0].z - ev.z);
    const minD = sim.playerCount === 2 ? Math.min(d0, Math.hypot(sim.players[1].x - ev.x, sim.players[1].z - ev.z)) : d0;
    if (minD > 130) return;
    distAtten = Math.max(0.15, 1 - minD / 130);
  }
  switch (ev.type) {
    case "cannon":
      audio.playSfx("cannon", { volume: 0.72 * distAtten, jitter: 0.08 });
      break;
    case "splash":
    case "cannon_hit":
      audio.playSfx("splash", { volume: 0.55 * distAtten, jitter: 0.1 });
      break;
    case "coin":
    case "territory_shift":
      audio.playSfx("coin", { volume: 0.75 });
      break;
    case "trade":
      audio.playSfx("coin", { volume: 0.72, rate: 1.12 });
      audio.playSfx("cheer", { volume: 0.45 });
      break;
    case "alert":
      audio.playSfx("alert", { volume: 0.78 });
      break;
    case "repair":
      audio.playSfx("repair", { volume: 0.52, minGapMs: 300 });
      break;
    case "cheer":
      audio.playSfx("cheer", { volume: 0.65 });
      break;
    case "brawl":
      audio.playSfx("brawl", { volume: 0.68 * distAtten });
      break;
    case "monster":
      audio.playSfx("monster", { volume: 0.72 });
      break;
    case "treasure_discover":
      audio.playSfx("coin", { volume: 0.65, rate: 1.25 });
      break;
    case "treasure_claim":
      audio.playSfx("coin", { volume: 0.85 });
      audio.playSfx("cheer", { volume: 0.75 });
      break;
    case "capture":
      audio.playSfx("coin", { volume: 0.82, rate: 1.08 });
      audio.playSfx("cheer", { volume: 0.8 });
      break;
    case "lightning": {
      const d0 = Math.hypot(sim.players[0].x - ev.x, sim.players[0].z - ev.z);
      const minD = sim.playerCount === 2 ? Math.min(d0, Math.hypot(sim.players[1].x - ev.x, sim.players[1].z - ev.z)) : d0;
      if (minD < 95) {
        const vol = Math.max(0.18, 0.5 * (1 - minD / 95));
        audio.playSfx("cannon", { volume: vol, rate: 0.44, minGapMs: 900 });
      }
      break;
    }
  }
}
function handleEventFeedback(ev, playAudio) {
  world.spawnEventVfx(ev);
  if (playAudio) playEventAudio(ev);
  if ((ev.type === "treasure_claim" || ev.type === "trade" || ev.type === "capture") && ev.playerId !== void 0 && ev.label) {
    hud.spawnFloatingText(ev.playerId, ev.label);
  }
}
function handleAction(playerId, action) {
  if (sim.screen !== "playing") return;
  if (playerId === 1 && sim.playerCount === 1) return;
  unlockAndStartMusic();
  if (action === "primary") sim.triggerPrimary(playerId);
  else if (action === "tradeCollect") sim.triggerTradeCollect(playerId);
  else if (action === "secondary") sim.triggerSecondary(playerId);
  else if (action === "feed") sim.triggerFeed(playerId);
  else if (action === "drink") sim.triggerDrink(playerId);
  else if (action === "repair") sim.triggerRepairToggle(playerId);
  else if (action === "lock") sim.triggerLockOn(playerId);
}
var hud = new GameHud({
  onStart: (p1Name, p2Name, aiCount, difficulty, playerCount) => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx("click", { volume: 0.5 });
    sim.startMatch(p1Name, p2Name, aiCount, difficulty, playerCount);
  },
  onRestart: () => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx("click", { volume: 0.5 });
    sim.startMatch(sim.players[0].name, sim.players[1].name, sim.aiCount, sim.difficulty, sim.playerCount);
  },
  onReturnToTitle: () => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx("click", { volume: 0.5 });
    sim.screen = "title";
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  onToggleMute: () => {
    unlockAndStartMusic();
    audio.toggleMute();
    return audio.isMuted();
  },
  onAction: handleAction
});
var keys = /* @__PURE__ */ new Set();
window.addEventListener("keydown", (e) => {
  const tag = e.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return;
  if (e.code === "KeyH") {
    if (sim.screen === "playing") hud.toggleHelp();
    return;
  }
  if (e.code === "Escape" && hud.isHelpOpen()) {
    hud.toggleHelp(false);
    return;
  }
  if (sim.screen === "playing" && !hud.isHelpOpen()) {
    if (e.code === "Space" || e.code === "ArrowUp" || e.code === "ArrowDown" || e.code === "ArrowLeft" || e.code === "ArrowRight" || e.code === "Slash") {
      e.preventDefault();
    }
    if (!keys.has(e.code)) {
      if (e.code === "KeyE") handleAction(0, "primary");
      else if (e.code === "KeyT") handleAction(0, "tradeCollect");
      else if (e.code === "KeyQ") handleAction(0, "secondary");
      else if (e.code === "KeyF") handleAction(0, "feed");
      else if (e.code === "KeyR") handleAction(0, "drink");
      else if (e.code === "KeyC") handleAction(0, "repair");
      else if (e.code === "KeyG" || e.code === "KeyX") handleAction(0, "lock");
      else if (sim.playerCount === 2 && (e.code === "Enter" || e.code === "NumpadEnter")) handleAction(1, "primary");
      else if (sim.playerCount === 2 && e.code === "KeyP") handleAction(1, "tradeCollect");
      else if (sim.playerCount === 2 && (e.code === "Slash" || e.code === "Backspace")) handleAction(1, "secondary");
      else if (sim.playerCount === 2 && (e.code === "KeyM" || e.code === "Comma")) handleAction(1, "feed");
      else if (sim.playerCount === 2 && e.code === "Period") handleAction(1, "drink");
      else if (sim.playerCount === 2 && (e.code === "Semicolon" || e.code === "Quote" || e.code === "KeyL")) handleAction(1, "repair");
      else if (sim.playerCount === 2 && (e.code === "KeyO" || e.code === "KeyK")) handleAction(1, "lock");
    }
  }
  keys.add(e.code);
});
window.addEventListener("keyup", (e) => {
  keys.delete(e.code);
});
var prevPadButtons = [[], []];
function readInputs() {
  const p1 = {
    forward: (keys.has("KeyW") ? 1 : 0) - (keys.has("KeyS") ? 1 : 0),
    turn: (keys.has("KeyD") ? 1 : 0) - (keys.has("KeyA") ? 1 : 0),
    boost: keys.has("Space")
  };
  const p2 = sim.playerCount === 2 ? {
    forward: (keys.has("ArrowUp") ? 1 : 0) - (keys.has("ArrowDown") ? 1 : 0),
    turn: (keys.has("ArrowRight") ? 1 : 0) - (keys.has("ArrowLeft") ? 1 : 0),
    boost: keys.has("ShiftRight") || keys.has("Numpad0")
  } : { forward: 0, turn: 0, boost: false };
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  const targets = [p1, p2];
  for (let i = 0; i < sim.playerCount; i++) {
    const gp = pads[i];
    if (!gp) continue;
    const axX = Math.abs(gp.axes[0] || 0) > 0.2 ? gp.axes[0] : 0;
    const axY = Math.abs(gp.axes[1] || 0) > 0.2 ? -gp.axes[1] : 0;
    if (axX !== 0) targets[i].turn = axX;
    if (axY !== 0) targets[i].forward = axY;
    if (gp.buttons[7]?.pressed || gp.buttons[5]?.pressed) targets[i].boost = true;
    const btnNow = [
      !!gp.buttons[0]?.pressed,
      // A -> primary (raid/combat)
      !!gp.buttons[1]?.pressed,
      // B -> secondary (retreat/upgrade)
      !!gp.buttons[2]?.pressed,
      // X -> feed
      !!gp.buttons[3]?.pressed,
      // Y -> drink
      !!gp.buttons[4]?.pressed,
      // LB -> repair
      !!gp.buttons[6]?.pressed
      // LT -> trade/collect
    ];
    const prev = prevPadButtons[i];
    if (btnNow[0] && !prev[0]) handleAction(i, "primary");
    if (btnNow[1] && !prev[1]) handleAction(i, "secondary");
    if (btnNow[2] && !prev[2]) handleAction(i, "feed");
    if (btnNow[3] && !prev[3]) handleAction(i, "drink");
    if (btnNow[4] && !prev[4]) handleAction(i, "repair");
    if (btnNow[5] && !prev[5]) handleAction(i, "tradeCollect");
    prevPadButtons[i] = btnNow;
  }
  return [p1, p2];
}
window.game = {
  state: sim.getSnapshot(),
  sim(seconds) {
    const fixed = 1 / 60;
    const steps = Math.max(1, Math.round(seconds / fixed));
    const idle = [
      { forward: 0, turn: 0, boost: false },
      { forward: 0, turn: 0, boost: false }
    ];
    for (let s = 0; s < steps; s++) {
      sim.step(fixed, idle);
    }
    for (const ev of sim.drainEvents()) {
      handleEventFeedback(ev, false);
    }
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  pause() {
    paused = true;
  },
  resume() {
    paused = false;
  },
  startMatch(p1Name, p2Name, aiCount, difficulty, playerCount) {
    sim.startMatch(p1Name || "Captain Rowan", p2Name || "Captain Thorne", aiCount, difficulty, playerCount);
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  triggerAction(playerId, action) {
    handleAction(playerId, action);
    for (const ev of sim.drainEvents()) {
      handleEventFeedback(ev, false);
    }
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToIsland(playerId, islandId) {
    const isl = sim.islands[islandId];
    if (!isl) return;
    const p = sim.players[playerId];
    p.x = isl.dockX;
    p.z = isl.dockZ;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToTreasure(playerId, treasureIndex) {
    const ti = sim.treasureIslands[treasureIndex];
    if (!ti) return;
    const p = sim.players[playerId];
    p.x = ti.dockX;
    p.z = ti.dockZ;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToMerchant(playerId, merchantIndex) {
    const ms = sim.merchants[merchantIndex];
    if (!ms) return;
    const p = sim.players[playerId];
    p.x = ms.x + 8.5;
    p.z = ms.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToRival(playerId) {
    const p = sim.players[playerId];
    const rival = sim.players[playerId === 0 ? 1 : 0];
    p.x = rival.x + 12;
    p.z = rival.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToStorm(playerId, stormIndex) {
    const s = sim.storms[stormIndex];
    if (!s) return;
    const p = sim.players[playerId];
    p.x = s.x;
    p.z = s.z;
    p.speed = 0;
    sim.step(1 / 60, [
      { forward: 0, turn: 0, boost: false },
      { forward: 0, turn: 0, boost: false }
    ]);
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToAI(playerId, aiIndex) {
    const ai = sim.aiCaptains[aiIndex];
    if (!ai) return;
    const p = sim.players[playerId];
    p.x = ai.x + 11;
    p.z = ai.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  },
  teleportPlayerToMonster(playerId, monsterIndex) {
    const m = sim.monsters[monsterIndex];
    if (!m) return;
    const p = sim.players[playerId];
    p.x = m.x + 12;
    p.z = m.z + 6;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  }
};
var timer = new THREE4.Timer();
var accumulator = 0;
var FIXED_DT = 1 / 60;
function animate(time) {
  requestAnimationFrame(animate);
  timer.update(time);
  const dt = Math.min(timer.getDelta(), 0.05);
  if (!paused && !hud.isHelpOpen()) {
    if (sim.screen === "playing") {
      const inputs = readInputs();
      accumulator += dt;
      while (accumulator >= FIXED_DT) {
        sim.step(FIXED_DT, inputs);
        accumulator -= FIXED_DT;
      }
      for (const ev of sim.drainEvents()) {
        handleEventFeedback(ev, true);
      }
    }
    world.syncAndUpdate(sim, dt);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game.state = sim.getSnapshot();
  }
  world.render(renderer, sim, width, height);
}
async function boot() {
  const audioPromise = audio.load({
    bgm: "assets/audio/bgm_nautical.mp3",
    cannon: "assets/audio/cannon.wav",
    splash: "assets/audio/splash.wav",
    coin: "assets/audio/coin.wav",
    alert: "assets/audio/alert.wav",
    repair: "assets/audio/repair.wav",
    cheer: "assets/audio/cheer.wav",
    brawl: "assets/audio/brawl.wav",
    monster: "assets/audio/monster.wav",
    click: "assets/audio/click.wav"
  }).then(() => {
    audioLoaded = true;
  }).catch(() => {
    audioLoaded = false;
  });
  await Promise.all([world.loadAssets(sim), audioPromise]);
  world.syncAndUpdate(sim, 0.016);
  await warmupShaders({
    renderer,
    scene: world.scene,
    camera: world.titleCamera
  });
  hud.setReady();
  hud.update(sim);
  window.game.state = sim.getSnapshot();
  requestAnimationFrame(animate);
}
boot().catch((err) => {
  console.error("Boot failed:", err);
  hud.setReady();
});
//# sourceMappingURL=data:application/json;base64,ewogICJ2ZXJzaW9uIjogMywKICAic291cmNlcyI6IFsiLi4vc3JjL21haW4udHMiLCAiLi4vLi4vb3B0L3BpbGxvd2ZvcnQvd2ViLWtpdC9wbGF0Zm9ybS50cyIsICIuLi8uLi9vcHQvcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvLnRzIiwgIi4uL3NyYy9odWQudHMiLCAiLi4vc3JjL2NvbnN0YW50cy50cyIsICIuLi9zcmMvc2hhZGVyV2FybXVwLnRzIiwgIi4uL3NyYy9zaW11bGF0aW9uLnRzIiwgIi4uL3NyYy93b3JsZC50cyJdLAogICJzb3VyY2VzQ29udGVudCI6IFsiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHsgY3JlYXRlQXVkaW8gfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L2F1ZGlvJztcbmltcG9ydCB7IEdhbWVIdWQgfSBmcm9tICcuL2h1ZCc7XG5pbXBvcnQgeyB3YXJtdXBTaGFkZXJzIH0gZnJvbSAnLi9zaGFkZXJXYXJtdXAnO1xuaW1wb3J0IHsgR2FtZVNpbXVsYXRpb24gfSBmcm9tICcuL3NpbXVsYXRpb24nO1xuaW1wb3J0IHR5cGUgeyBQbGF5ZXJJbnB1dCwgU2ltRXZlbnQgfSBmcm9tICcuL3R5cGVzJztcbmltcG9ydCB7IEdhbWVXb3JsZCB9IGZyb20gJy4vd29ybGQnO1xuXG5jb25zdCBjYW52YXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2FtZS1jYW52YXMnKSBhcyBIVE1MQ2FudmFzRWxlbWVudDtcbmNvbnN0IHJlbmRlcmVyID0gbmV3IFRIUkVFLldlYkdMUmVuZGVyZXIoeyBjYW52YXMsIGFudGlhbGlhczogdHJ1ZSwgcG93ZXJQcmVmZXJlbmNlOiAnaGlnaC1wZXJmb3JtYW5jZScgfSk7XG5yZW5kZXJlci5zZXRQaXhlbFJhdGlvKE1hdGgubWluKHdpbmRvdy5kZXZpY2VQaXhlbFJhdGlvIHx8IDEsIDIpKTtcbnJlbmRlcmVyLm91dHB1dENvbG9yU3BhY2UgPSBUSFJFRS5TUkdCQ29sb3JTcGFjZTtcbnJlbmRlcmVyLnRvbmVNYXBwaW5nID0gVEhSRUUuQUNFU0ZpbG1pY1RvbmVNYXBwaW5nO1xucmVuZGVyZXIudG9uZU1hcHBpbmdFeHBvc3VyZSA9IDEuMDY7XG5yZW5kZXJlci5zaGFkb3dNYXAuZW5hYmxlZCA9IHRydWU7XG5yZW5kZXJlci5zaGFkb3dNYXAudHlwZSA9IFRIUkVFLlBDRlNoYWRvd01hcDtcblxuY29uc3Qgc2ltID0gbmV3IEdhbWVTaW11bGF0aW9uKCk7XG5jb25zdCB3b3JsZCA9IG5ldyBHYW1lV29ybGQoKTtcbmNvbnN0IGF1ZGlvID0gY3JlYXRlQXVkaW8oeyBiZ21Wb2x1bWU6IDAuMzgsIHNmeFZvbHVtZTogMC42NSwgZGVmYXVsdFNmeE1pbkdhcE1zOiA3MCB9KTtcblxubGV0IGF1ZGlvVW5sb2NrZWQgPSBmYWxzZTtcbmxldCBhdWRpb0xvYWRlZCA9IGZhbHNlO1xubGV0IHBhdXNlZCA9IGZhbHNlO1xubGV0IHdpZHRoID0gd2luZG93LmlubmVyV2lkdGg7XG5sZXQgaGVpZ2h0ID0gd2luZG93LmlubmVySGVpZ2h0O1xuXG5mdW5jdGlvbiByZXNpemUoKTogdm9pZCB7XG4gIHdpZHRoID0gTWF0aC5tYXgoMSwgd2luZG93LmlubmVyV2lkdGgpO1xuICBoZWlnaHQgPSBNYXRoLm1heCgxLCB3aW5kb3cuaW5uZXJIZWlnaHQpO1xuICByZW5kZXJlci5zZXRTaXplKHdpZHRoLCBoZWlnaHQsIGZhbHNlKTtcbn1cbndpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdyZXNpemUnLCByZXNpemUpO1xucmVzaXplKCk7XG5cbmNhbnZhcy5hZGRFdmVudExpc3RlbmVyKCd3ZWJnbGNvbnRleHRsb3N0JywgKGUpID0+IHtcbiAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICBwYXVzZWQgPSB0cnVlO1xufSk7XG5jYW52YXMuYWRkRXZlbnRMaXN0ZW5lcignd2ViZ2xjb250ZXh0cmVzdG9yZWQnLCAoKSA9PiB7XG4gIHBhdXNlZCA9IGZhbHNlO1xufSk7XG5cbmZ1bmN0aW9uIHVubG9ja0FuZFN0YXJ0TXVzaWMoKTogdm9pZCB7XG4gIGlmICghYXVkaW9VbmxvY2tlZCkge1xuICAgIGF1ZGlvVW5sb2NrZWQgPSB0cnVlO1xuICAgIGF1ZGlvLnVubG9jaygpO1xuICB9XG4gIGlmIChhdWRpb0xvYWRlZCAmJiAhYXVkaW8uaXNNdXRlZCgpKSB7XG4gICAgYXVkaW8ucGxheUJnbSgnYmdtJywgeyBsb29wOiB0cnVlLCB2b2x1bWU6IDAuMzYsIGZhZGVNczogNjAwIH0pO1xuICB9XG59XG5cbmZ1bmN0aW9uIHBsYXlFdmVudEF1ZGlvKGV2OiBTaW1FdmVudCk6IHZvaWQge1xuICBpZiAoIWF1ZGlvVW5sb2NrZWQgfHwgIWF1ZGlvTG9hZGVkKSByZXR1cm47XG4gIGxldCBkaXN0QXR0ZW4gPSAxLjA7XG4gIGlmIChldi5wbGF5ZXJJZCA9PT0gdW5kZWZpbmVkICYmIChldi50eXBlID09PSAnY2Fubm9uJyB8fCBldi50eXBlID09PSAnY2Fubm9uX2hpdCcgfHwgZXYudHlwZSA9PT0gJ2JyYXdsJyB8fCBldi50eXBlID09PSAnc3BsYXNoJykpIHtcbiAgICBjb25zdCBkMCA9IE1hdGguaHlwb3Qoc2ltLnBsYXllcnNbMF0ueCAtIGV2LngsIHNpbS5wbGF5ZXJzWzBdLnogLSBldi56KTtcbiAgICBjb25zdCBtaW5EID1cbiAgICAgIHNpbS5wbGF5ZXJDb3VudCA9PT0gMlxuICAgICAgICA/IE1hdGgubWluKGQwLCBNYXRoLmh5cG90KHNpbS5wbGF5ZXJzWzFdLnggLSBldi54LCBzaW0ucGxheWVyc1sxXS56IC0gZXYueikpXG4gICAgICAgIDogZDA7XG4gICAgaWYgKG1pbkQgPiAxMzApIHJldHVybjtcbiAgICBkaXN0QXR0ZW4gPSBNYXRoLm1heCgwLjE1LCAxIC0gbWluRCAvIDEzMCk7XG4gIH1cbiAgc3dpdGNoIChldi50eXBlKSB7XG4gICAgY2FzZSAnY2Fubm9uJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2Nhbm5vbicsIHsgdm9sdW1lOiAwLjcyICogZGlzdEF0dGVuLCBqaXR0ZXI6IDAuMDggfSk7XG4gICAgICBicmVhaztcbiAgICBjYXNlICdzcGxhc2gnOlxuICAgIGNhc2UgJ2Nhbm5vbl9oaXQnOlxuICAgICAgYXVkaW8ucGxheVNmeCgnc3BsYXNoJywgeyB2b2x1bWU6IDAuNTUgKiBkaXN0QXR0ZW4sIGppdHRlcjogMC4xIH0pO1xuICAgICAgYnJlYWs7XG4gICAgY2FzZSAnY29pbic6XG4gICAgY2FzZSAndGVycml0b3J5X3NoaWZ0JzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NvaW4nLCB7IHZvbHVtZTogMC43NSB9KTtcbiAgICAgIGJyZWFrO1xuICAgIGNhc2UgJ3RyYWRlJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NvaW4nLCB7IHZvbHVtZTogMC43MiwgcmF0ZTogMS4xMiB9KTtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NoZWVyJywgeyB2b2x1bWU6IDAuNDUgfSk7XG4gICAgICBicmVhaztcbiAgICBjYXNlICdhbGVydCc6XG4gICAgICBhdWRpby5wbGF5U2Z4KCdhbGVydCcsIHsgdm9sdW1lOiAwLjc4IH0pO1xuICAgICAgYnJlYWs7XG4gICAgY2FzZSAncmVwYWlyJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ3JlcGFpcicsIHsgdm9sdW1lOiAwLjUyLCBtaW5HYXBNczogMzAwIH0pO1xuICAgICAgYnJlYWs7XG4gICAgY2FzZSAnY2hlZXInOlxuICAgICAgYXVkaW8ucGxheVNmeCgnY2hlZXInLCB7IHZvbHVtZTogMC42NSB9KTtcbiAgICAgIGJyZWFrO1xuICAgIGNhc2UgJ2JyYXdsJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2JyYXdsJywgeyB2b2x1bWU6IDAuNjggKiBkaXN0QXR0ZW4gfSk7XG4gICAgICBicmVhaztcbiAgICBjYXNlICdtb25zdGVyJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ21vbnN0ZXInLCB7IHZvbHVtZTogMC43MiB9KTtcbiAgICAgIGJyZWFrO1xuICAgIGNhc2UgJ3RyZWFzdXJlX2Rpc2NvdmVyJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NvaW4nLCB7IHZvbHVtZTogMC42NSwgcmF0ZTogMS4yNSB9KTtcbiAgICAgIGJyZWFrO1xuICAgIGNhc2UgJ3RyZWFzdXJlX2NsYWltJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NvaW4nLCB7IHZvbHVtZTogMC44NSB9KTtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NoZWVyJywgeyB2b2x1bWU6IDAuNzUgfSk7XG4gICAgICBicmVhaztcbiAgICBjYXNlICdjYXB0dXJlJzpcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NvaW4nLCB7IHZvbHVtZTogMC44MiwgcmF0ZTogMS4wOCB9KTtcbiAgICAgIGF1ZGlvLnBsYXlTZngoJ2NoZWVyJywgeyB2b2x1bWU6IDAuOCB9KTtcbiAgICAgIGJyZWFrO1xuICAgIGNhc2UgJ2xpZ2h0bmluZyc6IHtcbiAgICAgIC8vIERpc3RhbnQgdGh1bmRlciBpZiBhbiBhY3RpdmUgcGxheWVyIGlzIHJlYXNvbmFibHkgY2xvc2UgdG8gdGhlIHN0b3JtIHN0cmlrZVxuICAgICAgY29uc3QgZDAgPSBNYXRoLmh5cG90KHNpbS5wbGF5ZXJzWzBdLnggLSBldi54LCBzaW0ucGxheWVyc1swXS56IC0gZXYueik7XG4gICAgICBjb25zdCBtaW5EID1cbiAgICAgICAgc2ltLnBsYXllckNvdW50ID09PSAyXG4gICAgICAgICAgPyBNYXRoLm1pbihkMCwgTWF0aC5oeXBvdChzaW0ucGxheWVyc1sxXS54IC0gZXYueCwgc2ltLnBsYXllcnNbMV0ueiAtIGV2LnopKVxuICAgICAgICAgIDogZDA7XG4gICAgICBpZiAobWluRCA8IDk1KSB7XG4gICAgICAgIGNvbnN0IHZvbCA9IE1hdGgubWF4KDAuMTgsIDAuNSAqICgxIC0gbWluRCAvIDk1KSk7XG4gICAgICAgIGF1ZGlvLnBsYXlTZngoJ2Nhbm5vbicsIHsgdm9sdW1lOiB2b2wsIHJhdGU6IDAuNDQsIG1pbkdhcE1zOiA5MDAgfSk7XG4gICAgICB9XG4gICAgICBicmVhaztcbiAgICB9XG4gIH1cbn1cblxuZnVuY3Rpb24gaGFuZGxlRXZlbnRGZWVkYmFjayhldjogU2ltRXZlbnQsIHBsYXlBdWRpbzogYm9vbGVhbik6IHZvaWQge1xuICB3b3JsZC5zcGF3bkV2ZW50VmZ4KGV2KTtcbiAgaWYgKHBsYXlBdWRpbykgcGxheUV2ZW50QXVkaW8oZXYpO1xuICBpZiAoXG4gICAgKGV2LnR5cGUgPT09ICd0cmVhc3VyZV9jbGFpbScgfHwgZXYudHlwZSA9PT0gJ3RyYWRlJyB8fCBldi50eXBlID09PSAnY2FwdHVyZScpICYmXG4gICAgZXYucGxheWVySWQgIT09IHVuZGVmaW5lZCAmJlxuICAgIGV2LmxhYmVsXG4gICkge1xuICAgIGh1ZC5zcGF3bkZsb2F0aW5nVGV4dChldi5wbGF5ZXJJZCwgZXYubGFiZWwpO1xuICB9XG59XG5cbmZ1bmN0aW9uIGhhbmRsZUFjdGlvbihcbiAgcGxheWVySWQ6IDAgfCAxLFxuICBhY3Rpb246ICdwcmltYXJ5JyB8ICd0cmFkZUNvbGxlY3QnIHwgJ3NlY29uZGFyeScgfCAnZmVlZCcgfCAnZHJpbmsnIHwgJ3JlcGFpcicgfCAnbG9jaycsXG4pOiB2b2lkIHtcbiAgaWYgKHNpbS5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICBpZiAocGxheWVySWQgPT09IDEgJiYgc2ltLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gIHVubG9ja0FuZFN0YXJ0TXVzaWMoKTtcbiAgaWYgKGFjdGlvbiA9PT0gJ3ByaW1hcnknKSBzaW0udHJpZ2dlclByaW1hcnkocGxheWVySWQpO1xuICBlbHNlIGlmIChhY3Rpb24gPT09ICd0cmFkZUNvbGxlY3QnKSBzaW0udHJpZ2dlclRyYWRlQ29sbGVjdChwbGF5ZXJJZCk7XG4gIGVsc2UgaWYgKGFjdGlvbiA9PT0gJ3NlY29uZGFyeScpIHNpbS50cmlnZ2VyU2Vjb25kYXJ5KHBsYXllcklkKTtcbiAgZWxzZSBpZiAoYWN0aW9uID09PSAnZmVlZCcpIHNpbS50cmlnZ2VyRmVlZChwbGF5ZXJJZCk7XG4gIGVsc2UgaWYgKGFjdGlvbiA9PT0gJ2RyaW5rJykgc2ltLnRyaWdnZXJEcmluayhwbGF5ZXJJZCk7XG4gIGVsc2UgaWYgKGFjdGlvbiA9PT0gJ3JlcGFpcicpIHNpbS50cmlnZ2VyUmVwYWlyVG9nZ2xlKHBsYXllcklkKTtcbiAgZWxzZSBpZiAoYWN0aW9uID09PSAnbG9jaycpIHNpbS50cmlnZ2VyTG9ja09uKHBsYXllcklkKTtcbn1cblxuY29uc3QgaHVkID0gbmV3IEdhbWVIdWQoe1xuICBvblN0YXJ0OiAocDFOYW1lLCBwMk5hbWUsIGFpQ291bnQsIGRpZmZpY3VsdHksIHBsYXllckNvdW50KSA9PiB7XG4gICAgdW5sb2NrQW5kU3RhcnRNdXNpYygpO1xuICAgIGlmIChhdWRpb0xvYWRlZCkgYXVkaW8ucGxheVNmeCgnY2xpY2snLCB7IHZvbHVtZTogMC41IH0pO1xuICAgIHNpbS5zdGFydE1hdGNoKHAxTmFtZSwgcDJOYW1lLCBhaUNvdW50LCBkaWZmaWN1bHR5LCBwbGF5ZXJDb3VudCk7XG4gIH0sXG4gIG9uUmVzdGFydDogKCkgPT4ge1xuICAgIHVubG9ja0FuZFN0YXJ0TXVzaWMoKTtcbiAgICBpZiAoYXVkaW9Mb2FkZWQpIGF1ZGlvLnBsYXlTZngoJ2NsaWNrJywgeyB2b2x1bWU6IDAuNSB9KTtcbiAgICBzaW0uc3RhcnRNYXRjaChzaW0ucGxheWVyc1swXS5uYW1lLCBzaW0ucGxheWVyc1sxXS5uYW1lLCBzaW0uYWlDb3VudCwgc2ltLmRpZmZpY3VsdHksIHNpbS5wbGF5ZXJDb3VudCk7XG4gIH0sXG4gIG9uUmV0dXJuVG9UaXRsZTogKCkgPT4ge1xuICAgIHVubG9ja0FuZFN0YXJ0TXVzaWMoKTtcbiAgICBpZiAoYXVkaW9Mb2FkZWQpIGF1ZGlvLnBsYXlTZngoJ2NsaWNrJywgeyB2b2x1bWU6IDAuNSB9KTtcbiAgICBzaW0uc2NyZWVuID0gJ3RpdGxlJztcbiAgICBodWQudXBkYXRlKHNpbSk7XG4gICAgaHVkLnVwZGF0ZVdvcmxkQmFkZ2VzKHNpbSwgd29ybGQuY2FtZXJhcywgd2lkdGgsIGhlaWdodCk7XG4gICAgd2luZG93LmdhbWUhLnN0YXRlID0gc2ltLmdldFNuYXBzaG90KCk7XG4gIH0sXG4gIG9uVG9nZ2xlTXV0ZTogKCkgPT4ge1xuICAgIHVubG9ja0FuZFN0YXJ0TXVzaWMoKTtcbiAgICBhdWRpby50b2dnbGVNdXRlKCk7XG4gICAgcmV0dXJuIGF1ZGlvLmlzTXV0ZWQoKTtcbiAgfSxcbiAgb25BY3Rpb246IGhhbmRsZUFjdGlvbixcbn0pO1xuXG4vLyBLZXlib2FyZCAmIEdhbWVwYWQgSW5wdXRcbmNvbnN0IGtleXMgPSBuZXcgU2V0PHN0cmluZz4oKTtcbndpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgKGUpID0+IHtcbiAgY29uc3QgdGFnID0gKGUudGFyZ2V0IGFzIEhUTUxFbGVtZW50IHwgbnVsbCk/LnRhZ05hbWU7XG4gIGlmICh0YWcgPT09ICdJTlBVVCcgfHwgdGFnID09PSAnVEVYVEFSRUEnKSByZXR1cm47XG5cbiAgaWYgKGUuY29kZSA9PT0gJ0tleUgnKSB7XG4gICAgaWYgKHNpbS5zY3JlZW4gPT09ICdwbGF5aW5nJykgaHVkLnRvZ2dsZUhlbHAoKTtcbiAgICByZXR1cm47XG4gIH1cbiAgaWYgKGUuY29kZSA9PT0gJ0VzY2FwZScgJiYgaHVkLmlzSGVscE9wZW4oKSkge1xuICAgIGh1ZC50b2dnbGVIZWxwKGZhbHNlKTtcbiAgICByZXR1cm47XG4gIH1cblxuICBpZiAoc2ltLnNjcmVlbiA9PT0gJ3BsYXlpbmcnICYmICFodWQuaXNIZWxwT3BlbigpKSB7XG4gICAgaWYgKFxuICAgICAgZS5jb2RlID09PSAnU3BhY2UnIHx8XG4gICAgICBlLmNvZGUgPT09ICdBcnJvd1VwJyB8fFxuICAgICAgZS5jb2RlID09PSAnQXJyb3dEb3duJyB8fFxuICAgICAgZS5jb2RlID09PSAnQXJyb3dMZWZ0JyB8fFxuICAgICAgZS5jb2RlID09PSAnQXJyb3dSaWdodCcgfHxcbiAgICAgIGUuY29kZSA9PT0gJ1NsYXNoJ1xuICAgICkge1xuICAgICAgZS5wcmV2ZW50RGVmYXVsdCgpO1xuICAgIH1cblxuICAgIGlmICgha2V5cy5oYXMoZS5jb2RlKSkge1xuICAgICAgLy8gUDEgZGlzY3JldGUgYWN0aW9uc1xuICAgICAgaWYgKGUuY29kZSA9PT0gJ0tleUUnKSBoYW5kbGVBY3Rpb24oMCwgJ3ByaW1hcnknKTtcbiAgICAgIGVsc2UgaWYgKGUuY29kZSA9PT0gJ0tleVQnKSBoYW5kbGVBY3Rpb24oMCwgJ3RyYWRlQ29sbGVjdCcpO1xuICAgICAgZWxzZSBpZiAoZS5jb2RlID09PSAnS2V5UScpIGhhbmRsZUFjdGlvbigwLCAnc2Vjb25kYXJ5Jyk7XG4gICAgICBlbHNlIGlmIChlLmNvZGUgPT09ICdLZXlGJykgaGFuZGxlQWN0aW9uKDAsICdmZWVkJyk7XG4gICAgICBlbHNlIGlmIChlLmNvZGUgPT09ICdLZXlSJykgaGFuZGxlQWN0aW9uKDAsICdkcmluaycpO1xuICAgICAgZWxzZSBpZiAoZS5jb2RlID09PSAnS2V5QycpIGhhbmRsZUFjdGlvbigwLCAncmVwYWlyJyk7XG4gICAgICBlbHNlIGlmIChlLmNvZGUgPT09ICdLZXlHJyB8fCBlLmNvZGUgPT09ICdLZXlYJykgaGFuZGxlQWN0aW9uKDAsICdsb2NrJyk7XG5cbiAgICAgIC8vIFAyIGRpc2NyZXRlIGFjdGlvbnMgKG9ubHkgaW4gMi1wbGF5ZXIgbW9kZSlcbiAgICAgIGVsc2UgaWYgKHNpbS5wbGF5ZXJDb3VudCA9PT0gMiAmJiAoZS5jb2RlID09PSAnRW50ZXInIHx8IGUuY29kZSA9PT0gJ051bXBhZEVudGVyJykpIGhhbmRsZUFjdGlvbigxLCAncHJpbWFyeScpO1xuICAgICAgZWxzZSBpZiAoc2ltLnBsYXllckNvdW50ID09PSAyICYmIGUuY29kZSA9PT0gJ0tleVAnKSBoYW5kbGVBY3Rpb24oMSwgJ3RyYWRlQ29sbGVjdCcpO1xuICAgICAgZWxzZSBpZiAoc2ltLnBsYXllckNvdW50ID09PSAyICYmIChlLmNvZGUgPT09ICdTbGFzaCcgfHwgZS5jb2RlID09PSAnQmFja3NwYWNlJykpIGhhbmRsZUFjdGlvbigxLCAnc2Vjb25kYXJ5Jyk7XG4gICAgICBlbHNlIGlmIChzaW0ucGxheWVyQ291bnQgPT09IDIgJiYgKGUuY29kZSA9PT0gJ0tleU0nIHx8IGUuY29kZSA9PT0gJ0NvbW1hJykpIGhhbmRsZUFjdGlvbigxLCAnZmVlZCcpO1xuICAgICAgZWxzZSBpZiAoc2ltLnBsYXllckNvdW50ID09PSAyICYmIGUuY29kZSA9PT0gJ1BlcmlvZCcpIGhhbmRsZUFjdGlvbigxLCAnZHJpbmsnKTtcbiAgICAgIGVsc2UgaWYgKHNpbS5wbGF5ZXJDb3VudCA9PT0gMiAmJiAoZS5jb2RlID09PSAnU2VtaWNvbG9uJyB8fCBlLmNvZGUgPT09ICdRdW90ZScgfHwgZS5jb2RlID09PSAnS2V5TCcpKSBoYW5kbGVBY3Rpb24oMSwgJ3JlcGFpcicpO1xuICAgICAgZWxzZSBpZiAoc2ltLnBsYXllckNvdW50ID09PSAyICYmIChlLmNvZGUgPT09ICdLZXlPJyB8fCBlLmNvZGUgPT09ICdLZXlLJykpIGhhbmRsZUFjdGlvbigxLCAnbG9jaycpO1xuICAgIH1cbiAgfVxuICBrZXlzLmFkZChlLmNvZGUpO1xufSk7XG5cbndpbmRvdy5hZGRFdmVudExpc3RlbmVyKCdrZXl1cCcsIChlKSA9PiB7XG4gIGtleXMuZGVsZXRlKGUuY29kZSk7XG59KTtcblxuY29uc3QgcHJldlBhZEJ1dHRvbnM6IFtib29sZWFuW10sIGJvb2xlYW5bXV0gPSBbW10sIFtdXTtcblxuZnVuY3Rpb24gcmVhZElucHV0cygpOiBbUGxheWVySW5wdXQsIFBsYXllcklucHV0XSB7XG4gIGNvbnN0IHAxOiBQbGF5ZXJJbnB1dCA9IHtcbiAgICBmb3J3YXJkOiAoa2V5cy5oYXMoJ0tleVcnKSA/IDEgOiAwKSAtIChrZXlzLmhhcygnS2V5UycpID8gMSA6IDApLFxuICAgIHR1cm46IChrZXlzLmhhcygnS2V5RCcpID8gMSA6IDApIC0gKGtleXMuaGFzKCdLZXlBJykgPyAxIDogMCksXG4gICAgYm9vc3Q6IGtleXMuaGFzKCdTcGFjZScpLFxuICB9O1xuICBjb25zdCBwMjogUGxheWVySW5wdXQgPVxuICAgIHNpbS5wbGF5ZXJDb3VudCA9PT0gMlxuICAgICAgPyB7XG4gICAgICAgICAgZm9yd2FyZDogKGtleXMuaGFzKCdBcnJvd1VwJykgPyAxIDogMCkgLSAoa2V5cy5oYXMoJ0Fycm93RG93bicpID8gMSA6IDApLFxuICAgICAgICAgIHR1cm46IChrZXlzLmhhcygnQXJyb3dSaWdodCcpID8gMSA6IDApIC0gKGtleXMuaGFzKCdBcnJvd0xlZnQnKSA/IDEgOiAwKSxcbiAgICAgICAgICBib29zdDoga2V5cy5oYXMoJ1NoaWZ0UmlnaHQnKSB8fCBrZXlzLmhhcygnTnVtcGFkMCcpLFxuICAgICAgICB9XG4gICAgICA6IHsgZm9yd2FyZDogMCwgdHVybjogMCwgYm9vc3Q6IGZhbHNlIH07XG5cbiAgLy8gT3B0aW9uYWwgaGFyZHdhcmUgZ2FtZXBhZCBzdXBwb3J0IChQYWQgMCAtPiBQMSwgUGFkIDEgLT4gUDIpXG4gIGNvbnN0IHBhZHMgPSBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHMgPyBuYXZpZ2F0b3IuZ2V0R2FtZXBhZHMoKSA6IFtdO1xuICBjb25zdCB0YXJnZXRzOiBbUGxheWVySW5wdXQsIFBsYXllcklucHV0XSA9IFtwMSwgcDJdO1xuICBmb3IgKGxldCBpID0gMDsgaSA8IHNpbS5wbGF5ZXJDb3VudDsgaSsrKSB7XG4gICAgY29uc3QgZ3AgPSBwYWRzW2ldO1xuICAgIGlmICghZ3ApIGNvbnRpbnVlO1xuICAgIGNvbnN0IGF4WCA9IE1hdGguYWJzKGdwLmF4ZXNbMF0gfHwgMCkgPiAwLjIgPyBncC5heGVzWzBdIDogMDtcbiAgICBjb25zdCBheFkgPSBNYXRoLmFicyhncC5heGVzWzFdIHx8IDApID4gMC4yID8gLWdwLmF4ZXNbMV0gOiAwO1xuICAgIGlmIChheFggIT09IDApIHRhcmdldHNbaV0udHVybiA9IGF4WDtcbiAgICBpZiAoYXhZICE9PSAwKSB0YXJnZXRzW2ldLmZvcndhcmQgPSBheFk7XG4gICAgaWYgKGdwLmJ1dHRvbnNbN10/LnByZXNzZWQgfHwgZ3AuYnV0dG9uc1s1XT8ucHJlc3NlZCkgdGFyZ2V0c1tpXS5ib29zdCA9IHRydWU7XG5cbiAgICBjb25zdCBidG5Ob3cgPSBbXG4gICAgICAhIWdwLmJ1dHRvbnNbMF0/LnByZXNzZWQsIC8vIEEgLT4gcHJpbWFyeSAocmFpZC9jb21iYXQpXG4gICAgICAhIWdwLmJ1dHRvbnNbMV0/LnByZXNzZWQsIC8vIEIgLT4gc2Vjb25kYXJ5IChyZXRyZWF0L3VwZ3JhZGUpXG4gICAgICAhIWdwLmJ1dHRvbnNbMl0/LnByZXNzZWQsIC8vIFggLT4gZmVlZFxuICAgICAgISFncC5idXR0b25zWzNdPy5wcmVzc2VkLCAvLyBZIC0+IGRyaW5rXG4gICAgICAhIWdwLmJ1dHRvbnNbNF0/LnByZXNzZWQsIC8vIExCIC0+IHJlcGFpclxuICAgICAgISFncC5idXR0b25zWzZdPy5wcmVzc2VkLCAvLyBMVCAtPiB0cmFkZS9jb2xsZWN0XG4gICAgXTtcbiAgICBjb25zdCBwcmV2ID0gcHJldlBhZEJ1dHRvbnNbaV07XG4gICAgaWYgKGJ0bk5vd1swXSAmJiAhcHJldlswXSkgaGFuZGxlQWN0aW9uKGkgYXMgMCB8IDEsICdwcmltYXJ5Jyk7XG4gICAgaWYgKGJ0bk5vd1sxXSAmJiAhcHJldlsxXSkgaGFuZGxlQWN0aW9uKGkgYXMgMCB8IDEsICdzZWNvbmRhcnknKTtcbiAgICBpZiAoYnRuTm93WzJdICYmICFwcmV2WzJdKSBoYW5kbGVBY3Rpb24oaSBhcyAwIHwgMSwgJ2ZlZWQnKTtcbiAgICBpZiAoYnRuTm93WzNdICYmICFwcmV2WzNdKSBoYW5kbGVBY3Rpb24oaSBhcyAwIHwgMSwgJ2RyaW5rJyk7XG4gICAgaWYgKGJ0bk5vd1s0XSAmJiAhcHJldls0XSkgaGFuZGxlQWN0aW9uKGkgYXMgMCB8IDEsICdyZXBhaXInKTtcbiAgICBpZiAoYnRuTm93WzVdICYmICFwcmV2WzVdKSBoYW5kbGVBY3Rpb24oaSBhcyAwIHwgMSwgJ3RyYWRlQ29sbGVjdCcpO1xuICAgIHByZXZQYWRCdXR0b25zW2ldID0gYnRuTm93O1xuICB9XG5cbiAgcmV0dXJuIFtwMSwgcDJdO1xufVxuXG4vLyBFeHBvc2UgZGV0ZXJtaW5pc3RpYyB3aW5kb3cuZ2FtZSBoYW5kbGVcbndpbmRvdy5nYW1lID0ge1xuICBzdGF0ZTogc2ltLmdldFNuYXBzaG90KCksXG4gIHNpbShzZWNvbmRzOiBudW1iZXIpIHtcbiAgICBjb25zdCBmaXhlZCA9IDEgLyA2MDtcbiAgICBjb25zdCBzdGVwcyA9IE1hdGgubWF4KDEsIE1hdGgucm91bmQoc2Vjb25kcyAvIGZpeGVkKSk7XG4gICAgY29uc3QgaWRsZTogW1BsYXllcklucHV0LCBQbGF5ZXJJbnB1dF0gPSBbXG4gICAgICB7IGZvcndhcmQ6IDAsIHR1cm46IDAsIGJvb3N0OiBmYWxzZSB9LFxuICAgICAgeyBmb3J3YXJkOiAwLCB0dXJuOiAwLCBib29zdDogZmFsc2UgfSxcbiAgICBdO1xuICAgIGZvciAobGV0IHMgPSAwOyBzIDwgc3RlcHM7IHMrKykge1xuICAgICAgc2ltLnN0ZXAoZml4ZWQsIGlkbGUpO1xuICAgIH1cbiAgICBmb3IgKGNvbnN0IGV2IG9mIHNpbS5kcmFpbkV2ZW50cygpKSB7XG4gICAgICBoYW5kbGVFdmVudEZlZWRiYWNrKGV2LCBmYWxzZSk7XG4gICAgfVxuICAgIHdvcmxkLnN5bmNBbmRVcGRhdGUoc2ltLCAwLjAxNik7XG4gICAgaHVkLnVwZGF0ZShzaW0pO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxuICBwYXVzZSgpIHtcbiAgICBwYXVzZWQgPSB0cnVlO1xuICB9LFxuICByZXN1bWUoKSB7XG4gICAgcGF1c2VkID0gZmFsc2U7XG4gIH0sXG4gIHN0YXJ0TWF0Y2goXG4gICAgcDFOYW1lPzogc3RyaW5nLFxuICAgIHAyTmFtZT86IHN0cmluZyxcbiAgICBhaUNvdW50PzogbnVtYmVyLFxuICAgIGRpZmZpY3VsdHk/OiAnZWFzeScgfCAnbW9kZXJhdGUnIHwgJ2NvbXBldGl0aXZlJyxcbiAgICBwbGF5ZXJDb3VudD86IDEgfCAyLFxuICApIHtcbiAgICBzaW0uc3RhcnRNYXRjaChwMU5hbWUgfHwgJ0NhcHRhaW4gUm93YW4nLCBwMk5hbWUgfHwgJ0NhcHRhaW4gVGhvcm5lJywgYWlDb3VudCwgZGlmZmljdWx0eSwgcGxheWVyQ291bnQpO1xuICAgIHdvcmxkLnN5bmNBbmRVcGRhdGUoc2ltLCAwLjAxNik7XG4gICAgaHVkLnVwZGF0ZShzaW0pO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxuICB0cmlnZ2VyQWN0aW9uKHBsYXllcklkOiAwIHwgMSwgYWN0aW9uOiAncHJpbWFyeScgfCAndHJhZGVDb2xsZWN0JyB8ICdzZWNvbmRhcnknIHwgJ2ZlZWQnIHwgJ2RyaW5rJyB8ICdyZXBhaXInIHwgJ2xvY2snKSB7XG4gICAgaGFuZGxlQWN0aW9uKHBsYXllcklkLCBhY3Rpb24pO1xuICAgIGZvciAoY29uc3QgZXYgb2Ygc2ltLmRyYWluRXZlbnRzKCkpIHtcbiAgICAgIGhhbmRsZUV2ZW50RmVlZGJhY2soZXYsIGZhbHNlKTtcbiAgICB9XG4gICAgaHVkLnVwZGF0ZShzaW0pO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxuICB0ZWxlcG9ydFBsYXllclRvSXNsYW5kKHBsYXllcklkOiAwIHwgMSwgaXNsYW5kSWQ6IG51bWJlcikge1xuICAgIGNvbnN0IGlzbCA9IHNpbS5pc2xhbmRzW2lzbGFuZElkXTtcbiAgICBpZiAoIWlzbCkgcmV0dXJuO1xuICAgIGNvbnN0IHAgPSBzaW0ucGxheWVyc1twbGF5ZXJJZF07XG4gICAgcC54ID0gaXNsLmRvY2tYO1xuICAgIHAueiA9IGlzbC5kb2NrWjtcbiAgICBwLnNwZWVkID0gMDtcbiAgICB3b3JsZC5zeW5jQW5kVXBkYXRlKHNpbSwgMC4wMTYpO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxuICB0ZWxlcG9ydFBsYXllclRvVHJlYXN1cmUocGxheWVySWQ6IDAgfCAxLCB0cmVhc3VyZUluZGV4OiBudW1iZXIpIHtcbiAgICBjb25zdCB0aSA9IHNpbS50cmVhc3VyZUlzbGFuZHNbdHJlYXN1cmVJbmRleF07XG4gICAgaWYgKCF0aSkgcmV0dXJuO1xuICAgIGNvbnN0IHAgPSBzaW0ucGxheWVyc1twbGF5ZXJJZF07XG4gICAgcC54ID0gdGkuZG9ja1g7XG4gICAgcC56ID0gdGkuZG9ja1o7XG4gICAgcC5zcGVlZCA9IDA7XG4gICAgd29ybGQuc3luY0FuZFVwZGF0ZShzaW0sIDAuMDE2KTtcbiAgICBodWQudXBkYXRlV29ybGRCYWRnZXMoc2ltLCB3b3JsZC5jYW1lcmFzLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICB3aW5kb3cuZ2FtZSEuc3RhdGUgPSBzaW0uZ2V0U25hcHNob3QoKTtcbiAgfSxcbiAgdGVsZXBvcnRQbGF5ZXJUb01lcmNoYW50KHBsYXllcklkOiAwIHwgMSwgbWVyY2hhbnRJbmRleDogbnVtYmVyKSB7XG4gICAgY29uc3QgbXMgPSBzaW0ubWVyY2hhbnRzW21lcmNoYW50SW5kZXhdO1xuICAgIGlmICghbXMpIHJldHVybjtcbiAgICBjb25zdCBwID0gc2ltLnBsYXllcnNbcGxheWVySWRdO1xuICAgIHAueCA9IG1zLnggKyA4LjU7XG4gICAgcC56ID0gbXMuejtcbiAgICBwLnNwZWVkID0gMDtcbiAgICB3b3JsZC5zeW5jQW5kVXBkYXRlKHNpbSwgMC4wMTYpO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxuICB0ZWxlcG9ydFBsYXllclRvUml2YWwocGxheWVySWQ6IDAgfCAxKSB7XG4gICAgY29uc3QgcCA9IHNpbS5wbGF5ZXJzW3BsYXllcklkXTtcbiAgICBjb25zdCByaXZhbCA9IHNpbS5wbGF5ZXJzW3BsYXllcklkID09PSAwID8gMSA6IDBdO1xuICAgIHAueCA9IHJpdmFsLnggKyAxMi4wO1xuICAgIHAueiA9IHJpdmFsLno7XG4gICAgcC5zcGVlZCA9IDA7XG4gICAgd29ybGQuc3luY0FuZFVwZGF0ZShzaW0sIDAuMDE2KTtcbiAgICBodWQudXBkYXRlV29ybGRCYWRnZXMoc2ltLCB3b3JsZC5jYW1lcmFzLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICB3aW5kb3cuZ2FtZSEuc3RhdGUgPSBzaW0uZ2V0U25hcHNob3QoKTtcbiAgfSxcbiAgdGVsZXBvcnRQbGF5ZXJUb1N0b3JtKHBsYXllcklkOiAwIHwgMSwgc3Rvcm1JbmRleDogbnVtYmVyKSB7XG4gICAgY29uc3QgcyA9IHNpbS5zdG9ybXNbc3Rvcm1JbmRleF07XG4gICAgaWYgKCFzKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHNpbS5wbGF5ZXJzW3BsYXllcklkXTtcbiAgICBwLnggPSBzLng7XG4gICAgcC56ID0gcy56O1xuICAgIHAuc3BlZWQgPSAwO1xuICAgIHNpbS5zdGVwKDEgLyA2MCwgW1xuICAgICAgeyBmb3J3YXJkOiAwLCB0dXJuOiAwLCBib29zdDogZmFsc2UgfSxcbiAgICAgIHsgZm9yd2FyZDogMCwgdHVybjogMCwgYm9vc3Q6IGZhbHNlIH0sXG4gICAgXSk7XG4gICAgd29ybGQuc3luY0FuZFVwZGF0ZShzaW0sIDAuMDE2KTtcbiAgICBodWQudXBkYXRlKHNpbSk7XG4gICAgaHVkLnVwZGF0ZVdvcmxkQmFkZ2VzKHNpbSwgd29ybGQuY2FtZXJhcywgd2lkdGgsIGhlaWdodCk7XG4gICAgd2luZG93LmdhbWUhLnN0YXRlID0gc2ltLmdldFNuYXBzaG90KCk7XG4gIH0sXG4gIHRlbGVwb3J0UGxheWVyVG9BSShwbGF5ZXJJZDogMCB8IDEsIGFpSW5kZXg6IG51bWJlcikge1xuICAgIGNvbnN0IGFpID0gc2ltLmFpQ2FwdGFpbnNbYWlJbmRleF07XG4gICAgaWYgKCFhaSkgcmV0dXJuO1xuICAgIGNvbnN0IHAgPSBzaW0ucGxheWVyc1twbGF5ZXJJZF07XG4gICAgcC54ID0gYWkueCArIDExLjA7XG4gICAgcC56ID0gYWkuejtcbiAgICBwLnNwZWVkID0gMDtcbiAgICB3b3JsZC5zeW5jQW5kVXBkYXRlKHNpbSwgMC4wMTYpO1xuICAgIGh1ZC51cGRhdGUoc2ltKTtcbiAgICBodWQudXBkYXRlV29ybGRCYWRnZXMoc2ltLCB3b3JsZC5jYW1lcmFzLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICB3aW5kb3cuZ2FtZSEuc3RhdGUgPSBzaW0uZ2V0U25hcHNob3QoKTtcbiAgfSxcbiAgdGVsZXBvcnRQbGF5ZXJUb01vbnN0ZXIocGxheWVySWQ6IDAgfCAxLCBtb25zdGVySW5kZXg6IG51bWJlcikge1xuICAgIGNvbnN0IG0gPSBzaW0ubW9uc3RlcnNbbW9uc3RlckluZGV4XTtcbiAgICBpZiAoIW0pIHJldHVybjtcbiAgICBjb25zdCBwID0gc2ltLnBsYXllcnNbcGxheWVySWRdO1xuICAgIHAueCA9IG0ueCArIDEyLjA7XG4gICAgcC56ID0gbS56ICsgNi4wO1xuICAgIHAuc3BlZWQgPSAwO1xuICAgIHdvcmxkLnN5bmNBbmRVcGRhdGUoc2ltLCAwLjAxNik7XG4gICAgaHVkLnVwZGF0ZShzaW0pO1xuICAgIGh1ZC51cGRhdGVXb3JsZEJhZGdlcyhzaW0sIHdvcmxkLmNhbWVyYXMsIHdpZHRoLCBoZWlnaHQpO1xuICAgIHdpbmRvdy5nYW1lIS5zdGF0ZSA9IHNpbS5nZXRTbmFwc2hvdCgpO1xuICB9LFxufTtcblxuY29uc3QgdGltZXIgPSBuZXcgVEhSRUUuVGltZXIoKTtcbmxldCBhY2N1bXVsYXRvciA9IDA7XG5jb25zdCBGSVhFRF9EVCA9IDEgLyA2MDtcblxuZnVuY3Rpb24gYW5pbWF0ZSh0aW1lOiBudW1iZXIpOiB2b2lkIHtcbiAgcmVxdWVzdEFuaW1hdGlvbkZyYW1lKGFuaW1hdGUpO1xuICB0aW1lci51cGRhdGUodGltZSk7XG4gIGNvbnN0IGR0ID0gTWF0aC5taW4odGltZXIuZ2V0RGVsdGEoKSwgMC4wNSk7XG5cbiAgaWYgKCFwYXVzZWQgJiYgIWh1ZC5pc0hlbHBPcGVuKCkpIHtcbiAgICBpZiAoc2ltLnNjcmVlbiA9PT0gJ3BsYXlpbmcnKSB7XG4gICAgICBjb25zdCBpbnB1dHMgPSByZWFkSW5wdXRzKCk7XG4gICAgICBhY2N1bXVsYXRvciArPSBkdDtcbiAgICAgIHdoaWxlIChhY2N1bXVsYXRvciA+PSBGSVhFRF9EVCkge1xuICAgICAgICBzaW0uc3RlcChGSVhFRF9EVCwgaW5wdXRzKTtcbiAgICAgICAgYWNjdW11bGF0b3IgLT0gRklYRURfRFQ7XG4gICAgICB9XG4gICAgICBmb3IgKGNvbnN0IGV2IG9mIHNpbS5kcmFpbkV2ZW50cygpKSB7XG4gICAgICAgIGhhbmRsZUV2ZW50RmVlZGJhY2soZXYsIHRydWUpO1xuICAgICAgfVxuICAgIH1cbiAgICB3b3JsZC5zeW5jQW5kVXBkYXRlKHNpbSwgZHQpO1xuICAgIGh1ZC51cGRhdGUoc2ltKTtcbiAgICBodWQudXBkYXRlV29ybGRCYWRnZXMoc2ltLCB3b3JsZC5jYW1lcmFzLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICB3aW5kb3cuZ2FtZSEuc3RhdGUgPSBzaW0uZ2V0U25hcHNob3QoKTtcbiAgfVxuXG4gIHdvcmxkLnJlbmRlcihyZW5kZXJlciwgc2ltLCB3aWR0aCwgaGVpZ2h0KTtcbn1cblxuYXN5bmMgZnVuY3Rpb24gYm9vdCgpOiBQcm9taXNlPHZvaWQ+IHtcbiAgLy8gTG9hZCAzRCBHTEIgbW9kZWxzIGFuZCBhdWRpbyB0cmFja3MgaW4gcGFyYWxsZWxcbiAgY29uc3QgYXVkaW9Qcm9taXNlID0gYXVkaW9cbiAgICAubG9hZCh7XG4gICAgICBiZ206ICdhc3NldHMvYXVkaW8vYmdtX25hdXRpY2FsLm1wMycsXG4gICAgICBjYW5ub246ICdhc3NldHMvYXVkaW8vY2Fubm9uLndhdicsXG4gICAgICBzcGxhc2g6ICdhc3NldHMvYXVkaW8vc3BsYXNoLndhdicsXG4gICAgICBjb2luOiAnYXNzZXRzL2F1ZGlvL2NvaW4ud2F2JyxcbiAgICAgIGFsZXJ0OiAnYXNzZXRzL2F1ZGlvL2FsZXJ0LndhdicsXG4gICAgICByZXBhaXI6ICdhc3NldHMvYXVkaW8vcmVwYWlyLndhdicsXG4gICAgICBjaGVlcjogJ2Fzc2V0cy9hdWRpby9jaGVlci53YXYnLFxuICAgICAgYnJhd2w6ICdhc3NldHMvYXVkaW8vYnJhd2wud2F2JyxcbiAgICAgIG1vbnN0ZXI6ICdhc3NldHMvYXVkaW8vbW9uc3Rlci53YXYnLFxuICAgICAgY2xpY2s6ICdhc3NldHMvYXVkaW8vY2xpY2sud2F2JyxcbiAgICB9KVxuICAgIC50aGVuKCgpID0+IHtcbiAgICAgIGF1ZGlvTG9hZGVkID0gdHJ1ZTtcbiAgICB9KVxuICAgIC5jYXRjaCgoKSA9PiB7XG4gICAgICBhdWRpb0xvYWRlZCA9IGZhbHNlO1xuICAgIH0pO1xuXG4gIGF3YWl0IFByb21pc2UuYWxsKFt3b3JsZC5sb2FkQXNzZXRzKHNpbSksIGF1ZGlvUHJvbWlzZV0pO1xuICB3b3JsZC5zeW5jQW5kVXBkYXRlKHNpbSwgMC4wMTYpO1xuICBhd2FpdCB3YXJtdXBTaGFkZXJzKHtcbiAgICByZW5kZXJlcixcbiAgICBzY2VuZTogd29ybGQuc2NlbmUsXG4gICAgY2FtZXJhOiB3b3JsZC50aXRsZUNhbWVyYSxcbiAgfSk7XG5cbiAgaHVkLnNldFJlYWR5KCk7XG4gIGh1ZC51cGRhdGUoc2ltKTtcbiAgd2luZG93LmdhbWUhLnN0YXRlID0gc2ltLmdldFNuYXBzaG90KCk7XG4gIHJlcXVlc3RBbmltYXRpb25GcmFtZShhbmltYXRlKTtcbn1cblxuYm9vdCgpLmNhdGNoKChlcnIpID0+IHtcbiAgY29uc29sZS5lcnJvcignQm9vdCBmYWlsZWQ6JywgZXJyKTtcbiAgaHVkLnNldFJlYWR5KCk7XG59KTtcbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgUGxhdGZvcm0gc3RvcmFnZSwgYXV0by1zYXZlLCBhbmQgdG91Y2gtZ2FtZXBhZCBoZWxwZXJzIGZvclxuICogUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogV3JhcHMgYHdpbmRvdy5waWxsb3dmb3J0Py5zdG9yYWdlYCAod2l0aCBhIHNhZmUgYGxvY2FsU3RvcmFnZWAgZmFsbGJhY2sgZm9yXG4gKiBsb2NhbCBwbGF5dGVzdHMgYW5kIHN0YW5kYWxvbmUgcHJldmlld3MpIGFuZCBgd2luZG93LnBpbGxvd2ZvcnQ/LmdhbWVwYWRgXG4gKiBzbyBnYW1lcyBkbyBub3QgbmVlZCB0byByZS1pbXBsZW1lbnQgcGVyc2lzdGVuY2UgcGx1bWJpbmcgb3IgcmVhZCBTREsgYC5kLnRzYFxuICogZmlsZXMgb24gZXZlcnkgYnVpbGQuXG4gKi9cblxuLyoqIEEgdG91Y2gtZ2FtZXBhZCBidXR0b24gc3BlYyBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IHR5cGUgR2FtZXBhZEJ1dHRvbiA9IHRydWUgfCBzdHJpbmcgfCB7bGFiZWw6IHN0cmluZzsga2V5OiBzdHJpbmd9O1xuXG4vKiogVG91Y2gtZ2FtZXBhZCBjb250cm9sIGxheW91dCBtYXRjaGluZyBgcGlsbG93Zm9ydC9nYW1lcGFkLmQudHNgLiAqL1xuZXhwb3J0IGludGVyZmFjZSBHYW1lcGFkQ29udHJvbHMge1xuICBkcGFkPzogdHJ1ZSB8ICdhcnJvd3MnIHwgJ3dhc2QnO1xuICBhPzogR2FtZXBhZEJ1dHRvbjtcbiAgYj86IEdhbWVwYWRCdXR0b247XG4gIHg/OiBHYW1lcGFkQnV0dG9uO1xuICB5PzogR2FtZXBhZEJ1dHRvbjtcbiAgbG9vaz86IChkeDogbnVtYmVyLCBkeTogbnVtYmVyKSA9PiB2b2lkO1xuICB6b29tPzogdHJ1ZTtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHJlZ2lzdGVyQXV0b1NhdmUoKSwgbWF0Y2hpbmcgYHBpbGxvd2ZvcnQvc3RvcmFnZS5kLnRzYC4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQXV0b1NhdmVPcHRpb25zIHtcbiAgLyoqIFBlcmlvZGljIHNhdmUgaW50ZXJ2YWwgaW4gbXMgKGRlZmF1bHQgMTAwMDAsIG1pbiAxMDAwOyAwIGRpc2FibGVzKS4gKi9cbiAgaW50ZXJ2YWxNcz86IG51bWJlcjtcbiAgLyoqIFdoZW4gc2V0LCBwZXJzaXN0cyB0aGUgY2FsbGJhY2sncyByZXR1cm4gdmFsdWUgdW5kZXIgdGhpcyBzaW5nbGUga2V5LiAqL1xuICBrZXk/OiBzdHJpbmc7XG59XG5cbi8qKiBDYWxsYmFjayBwYXNzZWQgdG8gcmVnaXN0ZXJBdXRvU2F2ZSgpLiAqL1xuZXhwb3J0IHR5cGUgQXV0b1NhdmVDYWxsYmFjayA9IChcbiAgcmVhc29uOiBzdHJpbmcsXG4pID0+XG4gIHwgUmVjb3JkPHN0cmluZywgdW5rbm93bj5cbiAgfCB1bmtub3duXG4gIHwgdm9pZFxuICB8IFByb21pc2U8UmVjb3JkPHN0cmluZywgdW5rbm93bj4gfCB1bmtub3duIHwgdm9pZD47XG5cbmludGVyZmFjZSBQaWxsb3dmb3J0U3RvcmFnZSB7XG4gIGdldDxUID0gdW5rbm93bj4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZT86IFQpOiBQcm9taXNlPFQgfCBudWxsPjtcbiAgc2V0PFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD47XG4gIGRlbGV0ZShrZXk6IHN0cmluZyk6IFByb21pc2U8dm9pZD47XG4gIG9uQXV0b1NhdmUoY2FsbGJhY2s6IEF1dG9TYXZlQ2FsbGJhY2ssIG9wdGlvbnM/OiBBdXRvU2F2ZU9wdGlvbnMpOiAoKSA9PiB2b2lkO1xufVxuXG5pbnRlcmZhY2UgUGlsbG93Zm9ydEdsb2JhbCB7XG4gIHN0b3JhZ2U/OiBQaWxsb3dmb3J0U3RvcmFnZTtcbiAgZ2FtZXBhZD86IHtcbiAgICBzZXRDb250cm9scyhjb250cm9sczogR2FtZXBhZENvbnRyb2xzIHwgbnVsbCk6IHZvaWQ7XG4gIH07XG59XG5cbi8qKlxuICogTWF4IHRpbWUgKG1zKSB0byB3YWl0IGZvciB0aGUgcGFyZW50LWZyYW1lIHN0b3JhZ2UgYnJpZGdlIGJlZm9yZSBmYWxsaW5nIGJhY2tcbiAqIHRvIGBsb2NhbFN0b3JhZ2VgLiBQcmV2ZW50cyAxNXMgZnJlZXplcyB3aGVuIGEgZ2FtZSBpcyBlbWJlZGRlZCBpbiBhbiBpZnJhbWVcbiAqIHdpdGhvdXQgUGlsbG93Zm9ydCdzIHN0b3JhZ2UgaG9zdCAoZS5nLiBaaXBsaW5lIFN4UyBvciBDcm93ZFBpeCkuXG4gKi9cbmNvbnN0IEhPU1RfU1RPUkFHRV9USU1FT1VUX01TID0gMjAwMDtcblxuLyoqIFN0b3JhZ2UgaW5zdGFuY2VzIHRoYXQgdGltZWQgb3V0IHdpdGggbm8gaG9zdCByZXNwb25kZXIgKGNpcmN1aXQgYnJlYWtlcikuICovXG5jb25zdCB0aW1lZE91dFN0b3JhZ2VzID0gbmV3IFdlYWtTZXQ8UGlsbG93Zm9ydFN0b3JhZ2U+KCk7XG5cbmZ1bmN0aW9uIGdldFBpbGxvd2ZvcnQoKTogUGlsbG93Zm9ydEdsb2JhbCB8IHVuZGVmaW5lZCB7XG4gIHJldHVybiAoZ2xvYmFsVGhpcyBhcyB7cGlsbG93Zm9ydD86IFBpbGxvd2ZvcnRHbG9iYWx9KS5waWxsb3dmb3J0O1xufVxuXG5mdW5jdGlvbiBjYWxsSG9zdFN0b3JhZ2U8VD4oXG4gIHN0b3JhZ2U6IFBpbGxvd2ZvcnRTdG9yYWdlLFxuICBmbjogKCkgPT4gUHJvbWlzZTxUPixcbik6IFByb21pc2U8VD4ge1xuICBpZiAodGltZWRPdXRTdG9yYWdlcy5oYXMoc3RvcmFnZSkpIHtcbiAgICByZXR1cm4gUHJvbWlzZS5yZWplY3QobmV3IEVycm9yKCdIb3N0IHN0b3JhZ2UgdGltZWQgb3V0JykpO1xuICB9XG4gIHJldHVybiBuZXcgUHJvbWlzZTxUPigocmVzb2x2ZSwgcmVqZWN0KSA9PiB7XG4gICAgbGV0IHNldHRsZWQgPSBmYWxzZTtcbiAgICBjb25zdCB0aW1lciA9IHNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgaWYgKHNldHRsZWQpIHJldHVybjtcbiAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgdGltZWRPdXRTdG9yYWdlcy5hZGQoc3RvcmFnZSk7XG4gICAgICBjb25zb2xlLndhcm4oXG4gICAgICAgICdbd2ViLWtpdF0gaG9zdCBzdG9yYWdlIHRpbWVkIG91dDsgZmFsbGluZyBiYWNrIHRvIGxvY2FsU3RvcmFnZSBmb3IgdGhpcyBzZXNzaW9uLicsXG4gICAgICApO1xuICAgICAgcmVqZWN0KG5ldyBFcnJvcignSG9zdCBzdG9yYWdlIHRpbWVkIG91dCcpKTtcbiAgICB9LCBIT1NUX1NUT1JBR0VfVElNRU9VVF9NUyk7XG5cbiAgICBQcm9taXNlLnJlc29sdmUoKVxuICAgICAgLnRoZW4oZm4pXG4gICAgICAudGhlbihcbiAgICAgICAgKHZhbHVlKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVzb2x2ZSh2YWx1ZSk7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgICAoZXJyKSA9PiB7XG4gICAgICAgICAgY2xlYXJUaW1lb3V0KHRpbWVyKTtcbiAgICAgICAgICBpZiAoIXNldHRsZWQpIHtcbiAgICAgICAgICAgIHNldHRsZWQgPSB0cnVlO1xuICAgICAgICAgICAgcmVqZWN0KGVycik7XG4gICAgICAgICAgfVxuICAgICAgICB9LFxuICAgICAgKTtcbiAgfSk7XG59XG5cbmZ1bmN0aW9uIHJlYWRMb2NhbFN0b3JhZ2U8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFQge1xuICB0cnkge1xuICAgIGNvbnN0IHJhdyA9IGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5nZXRJdGVtKGtleSk7XG4gICAgaWYgKHJhdyA9PT0gbnVsbCB8fCByYXcgPT09IHVuZGVmaW5lZCkgcmV0dXJuIGRlZmF1bHRWYWx1ZTtcbiAgICByZXR1cm4gSlNPTi5wYXJzZShyYXcpIGFzIFQ7XG4gIH0gY2F0Y2gge1xuICAgIHJldHVybiBkZWZhdWx0VmFsdWU7XG4gIH1cbn1cblxuZnVuY3Rpb24gd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5OiBzdHJpbmcsIHZhbHVlOiB1bmtub3duKTogdm9pZCB7XG4gIHRyeSB7XG4gICAgaWYgKHZhbHVlID09PSB1bmRlZmluZWQpIHtcbiAgICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGNvbnN0IHNlcmlhbGl6ZWQgPSBKU09OLnN0cmluZ2lmeSh2YWx1ZSk7XG4gICAgaWYgKHNlcmlhbGl6ZWQgIT09IHVuZGVmaW5lZCkge1xuICAgICAgZ2xvYmFsVGhpcy5sb2NhbFN0b3JhZ2U/LnNldEl0ZW0oa2V5LCBzZXJpYWxpemVkKTtcbiAgICB9XG4gIH0gY2F0Y2gge1xuICAgIC8vIE9wYXF1ZSBibG9iOiBpZnJhbWVzIGFuZCBxdW90YSBlcnJvcnMgdGhyb3c7IGlnbm9yZSBzYWZlbHkuXG4gIH1cbn1cblxuLyoqXG4gKiBSZWFkcyBwZXJzaXN0ZWQgSlNPTiBmb3IgYGtleWAsIGZhbGxpbmcgYmFjayB0byBgbG9jYWxTdG9yYWdlYCBhbmQgdGhlblxuICogYGRlZmF1bHRWYWx1ZWAgd2hlbiBtaXNzaW5nIG9yIHVucmVhZGFibGUuXG4gKi9cbmV4cG9ydCBhc3luYyBmdW5jdGlvbiBsb2FkU3RhdGU8VD4oa2V5OiBzdHJpbmcsIGRlZmF1bHRWYWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uZ2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IHZhbHVlID0gYXdhaXQgY2FsbEhvc3RTdG9yYWdlKHN0b3JhZ2UsICgpID0+XG4gICAgICAgIHN0b3JhZ2UuZ2V0PFQ+KGtleSwgZGVmYXVsdFZhbHVlKSxcbiAgICAgICk7XG4gICAgICByZXR1cm4gdmFsdWUgPT09IG51bGwgfHwgdmFsdWUgPT09IHVuZGVmaW5lZCA/IGRlZmF1bHRWYWx1ZSA6IHZhbHVlO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgcmV0dXJuIHJlYWRMb2NhbFN0b3JhZ2Uoa2V5LCBkZWZhdWx0VmFsdWUpO1xufVxuXG4vKipcbiAqIFBlcnNpc3RzIEpTT04tc2VyaWFsaXphYmxlIGB2YWx1ZWAgdW5kZXIgYGtleWAgdmlhIHBsYXRmb3JtIHN0b3JhZ2UsIGZhbGxpbmdcbiAqIGJhY2sgdG8gYGxvY2FsU3RvcmFnZWAuIE5ldmVyIHRocm93cyBvbiBzdG9yYWdlIHVuYXZhaWxhYmlsaXR5LlxuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gc2F2ZVN0YXRlPFQ+KGtleTogc3RyaW5nLCB2YWx1ZTogVCk6IFByb21pc2U8VD4ge1xuICBjb25zdCBzdG9yYWdlID0gZ2V0UGlsbG93Zm9ydCgpPy5zdG9yYWdlO1xuICBpZiAoc3RvcmFnZT8uc2V0KSB7XG4gICAgdHJ5IHtcbiAgICAgIHJldHVybiBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5zZXQoa2V5LCB2YWx1ZSkpO1xuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gRmFsbCB0aHJvdWdoIHRvIGxvY2FsU3RvcmFnZSBmYWxsYmFjay5cbiAgICB9XG4gIH1cbiAgd3JpdGVMb2NhbFN0b3JhZ2Uoa2V5LCB2YWx1ZSk7XG4gIHJldHVybiB2YWx1ZTtcbn1cblxuLyoqIERlbGV0ZXMgYGtleWAgZnJvbSBwbGF0Zm9ybSBzdG9yYWdlIChvciBgbG9jYWxTdG9yYWdlYCBmYWxsYmFjaykuICovXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gZGVsZXRlU3RhdGUoa2V5OiBzdHJpbmcpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/LmRlbGV0ZSkge1xuICAgIHRyeSB7XG4gICAgICBhd2FpdCBjYWxsSG9zdFN0b3JhZ2Uoc3RvcmFnZSwgKCkgPT4gc3RvcmFnZS5kZWxldGUoa2V5KSk7XG4gICAgICByZXR1cm47XG4gICAgfSBjYXRjaCB7XG4gICAgICAvLyBGYWxsIHRocm91Z2ggdG8gbG9jYWxTdG9yYWdlIGZhbGxiYWNrLlxuICAgIH1cbiAgfVxuICB0cnkge1xuICAgIGdsb2JhbFRoaXMubG9jYWxTdG9yYWdlPy5yZW1vdmVJdGVtKGtleSk7XG4gIH0gY2F0Y2gge1xuICAgIC8vIElnbm9yZSBpbiBvcGFxdWUgaWZyYW1lcy5cbiAgfVxufVxuXG5mdW5jdGlvbiBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKFxuICBkYXRhOiB1bmtub3duLFxuICBvcHRpb25zOiBBdXRvU2F2ZU9wdGlvbnMsXG4pOiB2b2lkIHtcbiAgaWYgKGRhdGEgPT09IHVuZGVmaW5lZCB8fCBkYXRhID09PSBudWxsKSByZXR1cm47XG4gIGlmIChvcHRpb25zLmtleSkge1xuICAgIHdyaXRlTG9jYWxTdG9yYWdlKG9wdGlvbnMua2V5LCBkYXRhKTtcbiAgfSBlbHNlIGlmICh0eXBlb2YgZGF0YSA9PT0gJ29iamVjdCcgJiYgIUFycmF5LmlzQXJyYXkoZGF0YSkpIHtcbiAgICBmb3IgKGNvbnN0IFtrLCB2XSBvZiBPYmplY3QuZW50cmllcyhkYXRhIGFzIFJlY29yZDxzdHJpbmcsIHVua25vd24+KSkge1xuICAgICAgaWYgKHYgIT09IHVuZGVmaW5lZCkgd3JpdGVMb2NhbFN0b3JhZ2Uoaywgdik7XG4gICAgfVxuICB9XG59XG5cbmFzeW5jIGZ1bmN0aW9uIHBlcnNpc3RBdXRvU2F2ZVJlc3VsdChcbiAgZGF0YTogdW5rbm93bixcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zLFxuKTogUHJvbWlzZTx2b2lkPiB7XG4gIGlmIChkYXRhID09PSB1bmRlZmluZWQgfHwgZGF0YSA9PT0gbnVsbCkgcmV0dXJuO1xuICBpZiAob3B0aW9ucy5rZXkpIHtcbiAgICBhd2FpdCBzYXZlU3RhdGUob3B0aW9ucy5rZXksIGRhdGEpO1xuICB9IGVsc2UgaWYgKHR5cGVvZiBkYXRhID09PSAnb2JqZWN0JyAmJiAhQXJyYXkuaXNBcnJheShkYXRhKSkge1xuICAgIGF3YWl0IFByb21pc2UuYWxsKFxuICAgICAgT2JqZWN0LmVudHJpZXMoZGF0YSBhcyBSZWNvcmQ8c3RyaW5nLCB1bmtub3duPilcbiAgICAgICAgLmZpbHRlcigoWywgdl0pID0+IHYgIT09IHVuZGVmaW5lZClcbiAgICAgICAgLm1hcCgoW2ssIHZdKSA9PiBzYXZlU3RhdGUoaywgdikpLFxuICAgICk7XG4gIH1cbn1cblxuLyoqXG4gKiBSZWdpc3RlcnMgYW4gYXV0by1zYXZlIGNhbGxiYWNrIHVzaW5nIGBwaWxsb3dmb3J0LnN0b3JhZ2Uub25BdXRvU2F2ZWAgd2hlblxuICogYXZhaWxhYmxlLCBvciBmYWxscyBiYWNrIHRvIGB2aXNpYmlsaXR5Y2hhbmdlYCwgYHBhZ2VoaWRlYCwgYW5kIGEgcGVyaW9kaWNcbiAqIHRpbWVyIHdyaXRpbmcgdGhyb3VnaCBgc2F2ZVN0YXRlYC4gUmV0dXJucyBgdW5zdWJzY3JpYmUoKWAuXG4gKi9cbmV4cG9ydCBmdW5jdGlvbiByZWdpc3RlckF1dG9TYXZlKFxuICBjYWxsYmFjazogQXV0b1NhdmVDYWxsYmFjayxcbiAgb3B0aW9uczogQXV0b1NhdmVPcHRpb25zID0ge30sXG4pOiAoKSA9PiB2b2lkIHtcbiAgY29uc3Qgc3RvcmFnZSA9IGdldFBpbGxvd2ZvcnQoKT8uc3RvcmFnZTtcbiAgaWYgKHN0b3JhZ2U/Lm9uQXV0b1NhdmUgJiYgIXRpbWVkT3V0U3RvcmFnZXMuaGFzKHN0b3JhZ2UpKSB7XG4gICAgcmV0dXJuIHN0b3JhZ2Uub25BdXRvU2F2ZShhc3luYyAocmVhc29uKSA9PiB7XG4gICAgICBjb25zdCBkYXRhID0gYXdhaXQgY2FsbGJhY2socmVhc29uKTtcbiAgICAgIGlmICh0aW1lZE91dFN0b3JhZ2VzLmhhcyhzdG9yYWdlKSkge1xuICAgICAgICBhd2FpdCBwZXJzaXN0QXV0b1NhdmVSZXN1bHQoZGF0YSwgb3B0aW9ucyk7XG4gICAgICAgIHJldHVybiB1bmRlZmluZWQ7XG4gICAgICB9XG4gICAgICAvLyBNaXJyb3IgdG8gbG9jYWxTdG9yYWdlIChjYXVnaHQgbm8tb3AgaW4gcmVhbCBQaWxsb3dmb3J0IGdhbWUgaWZyYW1lcylcbiAgICAgIC8vIHNvIGhvc3RsZXNzIGlmcmFtZXMgc3RpbGwgcGVyc2lzdCBpZiBubyBlYXJsaWVyIHJlYWQgdGltZWQgb3V0LCB3aGlsZVxuICAgICAgLy8gcmV0dXJuaW5nIGBkYXRhYCBwcmVzZXJ2ZXMgc3RvcmFnZS5qcydzIHNldEJhdGNoICsgZmx1c2hJbW1lZGlhdGUuXG4gICAgICBtaXJyb3JBdXRvU2F2ZVRvTG9jYWxTdG9yYWdlKGRhdGEsIG9wdGlvbnMpO1xuICAgICAgcmV0dXJuIGRhdGE7XG4gICAgfSwgb3B0aW9ucyk7XG4gIH1cblxuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgY29uc3QgcnVuID0gYXN5bmMgKHJlYXNvbjogc3RyaW5nKSA9PiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgdHJ5IHtcbiAgICAgIGNvbnN0IGRhdGEgPSBhd2FpdCBjYWxsYmFjayhyZWFzb24pO1xuICAgICAgYXdhaXQgcGVyc2lzdEF1dG9TYXZlUmVzdWx0KGRhdGEsIG9wdGlvbnMpO1xuICAgIH0gY2F0Y2ggKGVycm9yKSB7XG4gICAgICBjb25zb2xlLmVycm9yKCdbd2ViLWtpdF0gYXV0by1zYXZlOicsIGVycm9yKTtcbiAgICB9XG4gIH07XG5cbiAgY29uc3QgYWJvcnQgPSBuZXcgQWJvcnRDb250cm9sbGVyKCk7XG4gIGNvbnN0IGxpc3RlbmVyT3B0cyA9IHtzaWduYWw6IGFib3J0LnNpZ25hbH07XG4gIGNvbnN0IGRvYyA9IChnbG9iYWxUaGlzIGFzIHtkb2N1bWVudD86IERvY3VtZW50fSkuZG9jdW1lbnQ7XG4gIGNvbnN0IHdpbiA9IChnbG9iYWxUaGlzIGFzIHt3aW5kb3c/OiBXaW5kb3d9KS53aW5kb3c7XG4gIGRvYz8uYWRkRXZlbnRMaXN0ZW5lcihcbiAgICAndmlzaWJpbGl0eWNoYW5nZScsXG4gICAgKCkgPT4ge1xuICAgICAgaWYgKGRvYz8udmlzaWJpbGl0eVN0YXRlID09PSAnaGlkZGVuJykgdm9pZCBydW4oJ3Zpc2liaWxpdHljaGFuZ2UnKTtcbiAgICB9LFxuICAgIGxpc3RlbmVyT3B0cyxcbiAgKTtcbiAgd2luPy5hZGRFdmVudExpc3RlbmVyKCdwYWdlaGlkZScsICgpID0+IHZvaWQgcnVuKCdwYWdlaGlkZScpLCBsaXN0ZW5lck9wdHMpO1xuXG4gIGNvbnN0IHJhd0ludGVydmFsID0gb3B0aW9ucy5pbnRlcnZhbE1zID8/IDEwMDAwO1xuICBsZXQgdGltZXI6IFJldHVyblR5cGU8dHlwZW9mIHNldEludGVydmFsPiB8IG51bGwgPSBudWxsO1xuICBpZiAoTnVtYmVyLmlzRmluaXRlKHJhd0ludGVydmFsKSAmJiByYXdJbnRlcnZhbCA+IDApIHtcbiAgICBjb25zdCBjbGFtcGVkTXMgPSBNYXRoLm1heCgxMDAwLCByYXdJbnRlcnZhbCk7XG4gICAgdGltZXIgPSBzZXRJbnRlcnZhbCgoKSA9PiB2b2lkIHJ1bignaW50ZXJ2YWwnKSwgY2xhbXBlZE1zKTtcbiAgfVxuXG4gIHJldHVybiAoKSA9PiB7XG4gICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgIGFib3J0LmFib3J0KCk7XG4gICAgaWYgKHRpbWVyICE9PSBudWxsKSBjbGVhckludGVydmFsKHRpbWVyKTtcbiAgfTtcbn1cblxuLyoqXG4gKiBTaG93cyBvciB1cGRhdGVzIHRvdWNoIGNvbnRyb2xzIG9uIHBob25lcywgb3IgaGlkZXMgdGhlbSB3aGVuIGBudWxsYC5cbiAqIFNhZmUgbm8tb3Agd2hlbiB0aGUgdG91Y2gtZ2FtZXBhZCBzY3JpcHQgaXMgbm90IGxvYWRlZC5cbiAqL1xuZXhwb3J0IGZ1bmN0aW9uIHNldFRvdWNoQ29udHJvbHMoY29udHJvbHM6IEdhbWVwYWRDb250cm9scyB8IG51bGwpOiB2b2lkIHtcbiAgdHJ5IHtcbiAgICAoXG4gICAgICBnbG9iYWxUaGlzIGFzIHtwaWxsb3dmb3J0PzogUGlsbG93Zm9ydEdsb2JhbH1cbiAgICApLnBpbGxvd2ZvcnQ/LmdhbWVwYWQ/LnNldENvbnRyb2xzKGNvbnRyb2xzKTtcbiAgfSBjYXRjaCB7XG4gICAgLy8gSWdub3JlIGlmIHRvdWNoLWdhbWVwYWQgaG9zdCBzY3JpcHQgaXMgdW5hdmFpbGFibGUuXG4gIH1cbn1cbiIsICIvKipcbiAqIEBmaWxlb3ZlcnZpZXcgRW5naW5lLWFnbm9zdGljIFdlYiBBdWRpbyBwbHVtYmluZyBmb3IgUGlsbG93Zm9ydCBXZWIgZ2FtZXMuXG4gKlxuICogSGFuZGxlcyBmaXJzdC1nZXN0dXJlIEF1ZGlvQ29udGV4dCB1bmxvY2ssIGlmcmFtZS1zYWZlIGBmZXRjaChzdHJpbmcpYCBhdWRpb1xuICogbG9hZGluZywgbG9vcGluZyBCR00gd2l0aCBjcm9zc2ZhZGUvc3RvcCwgcmF0ZS1saW1pdGVkIG9uZS1zaG90IFNGWCwgdm9sdW1lXG4gKiBidXNlcywgYW5kIG9wdGlvbmFsIG11dGUgcGVyc2lzdGVuY2UuIENvbnRhaW5zIG5vIHByZXNldCBzb3VuZHM7IGV4cG9zZXNcbiAqIGBjb250ZXh0YCBhbmQgYHNmeEdhaW5gL2BiZ21HYWluYCBzbyBnYW1lcyB3aXRoIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzIGNhblxuICogY29ubmVjdCBpbnRvIHRoZSBzYW1lIHVubG9ja2VkLCBtdXRlLWF3YXJlIGJ1cy5cbiAqL1xuXG5pbXBvcnQge2xvYWRTdGF0ZSwgc2F2ZVN0YXRlfSBmcm9tICdAcGlsbG93Zm9ydC93ZWIta2l0L3BsYXRmb3JtJztcblxuLyoqIE9wdGlvbnMgZm9yIGNyZWF0ZUF1ZGlvKCkuICovXG5leHBvcnQgaW50ZXJmYWNlIEF1ZGlvT3B0aW9ucyB7XG4gIC8qKiBJbml0aWFsIEJHTSBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC41LiAqL1xuICBiZ21Wb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIFNGWCBidXMgZ2FpbiBpbiBbMCwgMV0uIERlZmF1bHQgMC44LiAqL1xuICBzZnhWb2x1bWU/OiBudW1iZXI7XG4gIC8qKiBJbml0aWFsIG11dGUgc3RhdGUgKG92ZXJyaWRkZW4gaWYgYG11dGVTdG9yYWdlS2V5YCBoYXMgYSBzYXZlZCB2YWx1ZSkuICovXG4gIG11dGVkPzogYm9vbGVhbjtcbiAgLyoqIFdoZW4gc2V0LCBsb2FkcyBhbmQgcGVyc2lzdHMgdGhlIG11dGUgYm9vbGVhbiB1bmRlciB0aGlzIHN0b3JhZ2Uga2V5LiAqL1xuICBtdXRlU3RvcmFnZUtleT86IHN0cmluZztcbiAgLyoqIERlZmF1bHQgbWluaW11bSBtcyBiZXR3ZWVuIGlkZW50aWNhbCBTRlggcGxheXMuIERlZmF1bHQgNDAuICovXG4gIGRlZmF1bHRTZnhNaW5HYXBNcz86IG51bWJlcjtcbiAgLyoqIFRlc3QgaG9vayBmb3Igc3VwcGx5aW5nIGEgZmFrZSBBdWRpb0NvbnRleHQuICovXG4gIGNyZWF0ZUNvbnRleHQ/OiAoKSA9PiBBdWRpb0NvbnRleHQ7XG4gIC8qKiBUZXN0IGhvb2sgZm9yIHRoZSBtb25vdG9uaWMgY2xvY2sgKG1zKS4gRGVmYXVsdHMgdG8gYHBlcmZvcm1hbmNlLm5vd2AuICovXG4gIG5vdz86ICgpID0+IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlCZ20oKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgQmdtUGxheU9wdGlvbnMge1xuICBsb29wPzogYm9vbGVhbjtcbiAgLyoqIFBlci10cmFjayBnYWluIG11bHRpcGxpZXIgaW4gWzAsIDFdLiBEZWZhdWx0IDEuICovXG4gIHZvbHVtZT86IG51bWJlcjtcbiAgLyoqIE9wdGlvbmFsIGZhZGUtaW4vb3V0IGR1cmF0aW9uIGluIG1zLiBEZWZhdWx0IDAuICovXG4gIGZhZGVNcz86IG51bWJlcjtcbn1cblxuLyoqIE9wdGlvbnMgZm9yIHBsYXlTZngoKS4gKi9cbmV4cG9ydCBpbnRlcmZhY2UgU2Z4UGxheU9wdGlvbnMge1xuICAvKiogUGVyLXBsYXkgZ2FpbiBtdWx0aXBsaWVyIGluIFswLCAxXS4gRGVmYXVsdCAxLiAqL1xuICB2b2x1bWU/OiBudW1iZXI7XG4gIC8qKiBCYXNlIHBsYXliYWNrIHJhdGUuIERlZmF1bHQgMS4gKi9cbiAgcmF0ZT86IG51bWJlcjtcbiAgLyoqIFJhbmRvbSBcdTAwQjEgcGxheWJhY2sgcmF0ZSBzcHJlYWQgKGUuZy4gMC4wOCBcdTIxOTIgW3JhdGUtMC4wOCwgcmF0ZSswLjA4XSkuICovXG4gIGppdHRlcj86IG51bWJlcjtcbiAgLyoqIE1pbmltdW0gbXMgYmV0d2VlbiBwbGF5cyBvZiB0aGUgc2FtZSBrZXkuIERlZmF1bHRzIHRvIGBkZWZhdWx0U2Z4TWluR2FwTXNgLiAqL1xuICBtaW5HYXBNcz86IG51bWJlcjtcbn1cblxuLyoqIEhhbmRsZSByZXR1cm5lZCBieSBjcmVhdGVBdWRpbygpLiAqL1xuZXhwb3J0IGludGVyZmFjZSBBdWRpb01hbmFnZXIge1xuICAvKiogVW5sb2NrZWQgQXVkaW9Db250ZXh0IChudWxsIGJlZm9yZSBmaXJzdCB1bmxvY2sgb3Igd2hlbiB1bnN1cHBvcnRlZCkuICovXG4gIHJlYWRvbmx5IGNvbnRleHQ6IEF1ZGlvQ29udGV4dCB8IG51bGw7XG4gIC8qKiBCR00gZ2FpbiBidXMgZm9yIGN1c3RvbSByb3V0aW5nLiAqL1xuICByZWFkb25seSBiZ21HYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBTRlggZ2FpbiBidXMgZm9yIGN1c3RvbSBXZWIgQXVkaW8gc3ludGhzLiAqL1xuICByZWFkb25seSBzZnhHYWluOiBHYWluTm9kZSB8IG51bGw7XG4gIC8qKiBMYXppbHkgY3JlYXRlcyBhbmQgcmVzdW1lcyB0aGUgQXVkaW9Db250ZXh0OyBzYWZlIHRvIGNhbGwgcmVwZWF0ZWRseS4gKi9cbiAgdW5sb2NrKCk6IFByb21pc2U8dm9pZD47XG4gIC8qKiBQcmVsb2FkcyBuYW1lZCBhdWRpbyBVUkxzIGluIHBhcmFsbGVsOyBuZXZlciByZWplY3RzIG9uIG1pc3NpbmcgZmlsZXMuICovXG4gIGxvYWQoXG4gICAgdHJhY2tzOiBSZWNvcmQ8c3RyaW5nLCBzdHJpbmcgfCBVUkw+LFxuICApOiBQcm9taXNlPHtsb2FkZWQ6IHN0cmluZ1tdOyBmYWlsZWQ6IHN0cmluZ1tdfT47XG4gIC8qKiBQbGF5cyBhIHByZWxvYWRlZCBrZXkgb3IgVVJMIGFzIGxvb3BpbmcgQkdNLiAqL1xuICBwbGF5QmdtKGtleU9yVXJsOiBzdHJpbmcsIG9wdGlvbnM/OiBCZ21QbGF5T3B0aW9ucyk6IHZvaWQ7XG4gIC8qKiBTdG9wcyBhY3RpdmUgQkdNICh3aXRoIG9wdGlvbmFsIGZhZGUtb3V0IGluIG1zKS4gKi9cbiAgc3RvcEJnbShmYWRlTXM/OiBudW1iZXIpOiB2b2lkO1xuICAvKiogUGxheXMgYSBwcmVsb2FkZWQga2V5IG9yIFVSTCBhcyBhIG9uZS1zaG90IFNGWC4gKi9cbiAgcGxheVNmeChrZXlPclVybDogc3RyaW5nLCBvcHRpb25zPzogU2Z4UGxheU9wdGlvbnMpOiB2b2lkO1xuICBzZXRNdXRlZChtdXRlZDogYm9vbGVhbik6IHZvaWQ7XG4gIHRvZ2dsZU11dGUoKTogYm9vbGVhbjtcbiAgaXNNdXRlZCgpOiBib29sZWFuO1xuICBzZXRCZ21Wb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICBzZXRTZnhWb2x1bWUodm9sdW1lOiBudW1iZXIpOiB2b2lkO1xuICAvKiogU3RvcHMgYXVkaW8sIHJlbW92ZXMgZ2VzdHVyZSBsaXN0ZW5lcnMsIGFuZCBjbG9zZXMgdGhlIEF1ZGlvQ29udGV4dC4gKi9cbiAgZGlzcG9zZSgpOiB2b2lkO1xufVxuXG5mdW5jdGlvbiBjbGFtcDAxKHY6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiBOdW1iZXIuaXNGaW5pdGUodikgPyBNYXRoLm1pbigxLCBNYXRoLm1heCgwLCB2KSkgOiAwO1xufVxuXG5hc3luYyBmdW5jdGlvbiByZWFkU2F2ZWRNdXRlKGtleTogc3RyaW5nKTogUHJvbWlzZTxib29sZWFuIHwgbnVsbD4ge1xuICBjb25zdCB2YWwgPSBhd2FpdCBsb2FkU3RhdGU8Ym9vbGVhbiB8IG51bGw+KGtleSwgbnVsbCk7XG4gIHJldHVybiB0eXBlb2YgdmFsID09PSAnYm9vbGVhbicgPyB2YWwgOiBudWxsO1xufVxuXG5mdW5jdGlvbiB3cml0ZVNhdmVkTXV0ZShrZXk6IHN0cmluZywgbXV0ZWQ6IGJvb2xlYW4pOiB2b2lkIHtcbiAgdm9pZCBzYXZlU3RhdGUoa2V5LCBtdXRlZCk7XG59XG5cbi8qKiBDcmVhdGVzIGFuIGVuZ2luZS1hZ25vc3RpYyBXZWIgQXVkaW8gbWFuYWdlciB3aXRoIGF1dG9tYXRpYyBnZXN0dXJlIHVubG9jay4gKi9cbmV4cG9ydCBmdW5jdGlvbiBjcmVhdGVBdWRpbyhvcHRpb25zOiBBdWRpb09wdGlvbnMgPSB7fSk6IEF1ZGlvTWFuYWdlciB7XG4gIGxldCBiZ21Wb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuYmdtVm9sdW1lID8/IDAuNSk7XG4gIGxldCBzZnhWb2x1bWUgPSBjbGFtcDAxKG9wdGlvbnMuc2Z4Vm9sdW1lID8/IDAuOCk7XG4gIGxldCBtdXRlZCA9IEJvb2xlYW4ob3B0aW9ucy5tdXRlZCA/PyBmYWxzZSk7XG4gIGNvbnN0IG11dGVTdG9yYWdlS2V5ID0gb3B0aW9ucy5tdXRlU3RvcmFnZUtleTtcbiAgY29uc3QgZGVmYXVsdFNmeE1pbkdhcE1zID0gTWF0aC5tYXgoMCwgb3B0aW9ucy5kZWZhdWx0U2Z4TWluR2FwTXMgPz8gNDApO1xuICBjb25zdCBub3cgPSBvcHRpb25zLm5vdyA/PyAoKCkgPT4gcGVyZm9ybWFuY2Uubm93KCkpO1xuXG4gIGxldCBjdHg6IEF1ZGlvQ29udGV4dCB8IG51bGwgPSBudWxsO1xuICBsZXQgbWFzdGVyR2FpbjogR2Fpbk5vZGUgfCBudWxsID0gbnVsbDtcbiAgbGV0IGJnbUdhaW46IEdhaW5Ob2RlIHwgbnVsbCA9IG51bGw7XG4gIGxldCBzZnhHYWluOiBHYWluTm9kZSB8IG51bGwgPSBudWxsO1xuICBsZXQgZGlzcG9zZWQgPSBmYWxzZTtcbiAgbGV0IG11dGVFeHBsaWNpdGx5U2V0ID0gZmFsc2U7XG5cbiAgY29uc3QgcmF3Qnl0ZXMgPSBuZXcgTWFwPHN0cmluZywgQXJyYXlCdWZmZXI+KCk7XG4gIGNvbnN0IGRlY29kZWQgPSBuZXcgTWFwPHN0cmluZywgQXVkaW9CdWZmZXI+KCk7XG4gIGNvbnN0IHBlbmRpbmdMb2FkcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPHZvaWQ+PigpO1xuICBjb25zdCByZWdpc3RlcmVkS2V5cyA9IG5ldyBTZXQ8c3RyaW5nPigpO1xuICBjb25zdCBwZW5kaW5nRGVjb2RlcyA9IG5ldyBNYXA8c3RyaW5nLCBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4+KCk7XG4gIGNvbnN0IGxhc3RTZnhBdCA9IG5ldyBNYXA8c3RyaW5nLCBudW1iZXI+KCk7XG5cbiAgbGV0IGN1cnJlbnRCZ206IHtcbiAgICBrZXk6IHN0cmluZztcbiAgICBzb3VyY2U6IEF1ZGlvQnVmZmVyU291cmNlTm9kZTtcbiAgICBnYWluOiBHYWluTm9kZTtcbiAgfSB8IG51bGwgPSBudWxsO1xuICBsZXQgcGVuZGluZ0JnbToge2tleTogc3RyaW5nOyBvcHRzOiBCZ21QbGF5T3B0aW9uc30gfCBudWxsID0gbnVsbDtcbiAgbGV0IGxvYWRpbmdCZ21LZXk6IHN0cmluZyB8IG51bGwgPSBudWxsO1xuICBsZXQgYmdtR2VuZXJhdGlvbiA9IDA7XG5cbiAgaWYgKG11dGVTdG9yYWdlS2V5KSB7XG4gICAgdm9pZCByZWFkU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5KS50aGVuKChzYXZlZCkgPT4ge1xuICAgICAgaWYgKCFkaXNwb3NlZCAmJiAhbXV0ZUV4cGxpY2l0bHlTZXQgJiYgc2F2ZWQgIT09IG51bGwpIHtcbiAgICAgICAgbXV0ZWQgPSBzYXZlZDtcbiAgICAgICAgc3luY0dhaW5zKCk7XG4gICAgICB9XG4gICAgfSk7XG4gIH1cblxuICBmdW5jdGlvbiBzeW5jR2FpbnMoKTogdm9pZCB7XG4gICAgaWYgKG1hc3RlckdhaW4pIG1hc3RlckdhaW4uZ2Fpbi52YWx1ZSA9IG11dGVkID8gMCA6IDE7XG4gICAgaWYgKGJnbUdhaW4pIGJnbUdhaW4uZ2Fpbi52YWx1ZSA9IGJnbVZvbHVtZTtcbiAgICBpZiAoc2Z4R2Fpbikgc2Z4R2Fpbi5nYWluLnZhbHVlID0gc2Z4Vm9sdW1lO1xuICB9XG5cbiAgZnVuY3Rpb24gZW5zdXJlQ29udGV4dCgpOiBBdWRpb0NvbnRleHQgfCBudWxsIHtcbiAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgIGlmIChjdHgpIHJldHVybiBjdHg7XG4gICAgY29uc3QgY3RvciA9XG4gICAgICBvcHRpb25zLmNyZWF0ZUNvbnRleHQgPz9cbiAgICAgICgoKSA9PiB7XG4gICAgICAgIGNvbnN0IEF1ZGlvQ3R4ID1cbiAgICAgICAgICBnbG9iYWxUaGlzLkF1ZGlvQ29udGV4dCA/P1xuICAgICAgICAgIChnbG9iYWxUaGlzIGFzIHt3ZWJraXRBdWRpb0NvbnRleHQ/OiB0eXBlb2YgQXVkaW9Db250ZXh0fSlcbiAgICAgICAgICAgIC53ZWJraXRBdWRpb0NvbnRleHQ7XG4gICAgICAgIGlmICghQXVkaW9DdHgpIHRocm93IG5ldyBFcnJvcignQXVkaW9Db250ZXh0IHVuYXZhaWxhYmxlJyk7XG4gICAgICAgIHJldHVybiBuZXcgQXVkaW9DdHgoKTtcbiAgICAgIH0pO1xuICAgIHRyeSB7XG4gICAgICBjdHggPSBjdG9yKCk7XG4gICAgICBtYXN0ZXJHYWluID0gY3R4LmNyZWF0ZUdhaW4oKTtcbiAgICAgIGJnbUdhaW4gPSBjdHguY3JlYXRlR2FpbigpO1xuICAgICAgc2Z4R2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBiZ21HYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBzZnhHYWluLmNvbm5lY3QobWFzdGVyR2Fpbik7XG4gICAgICBtYXN0ZXJHYWluLmNvbm5lY3QoY3R4LmRlc3RpbmF0aW9uKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgICAgcmV0dXJuIGN0eDtcbiAgICB9IGNhdGNoIHtcbiAgICAgIGN0eCA9IG51bGw7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiBmZXRjaEJ5dGVzKHVybDogc3RyaW5nIHwgVVJMKTogUHJvbWlzZTxBcnJheUJ1ZmZlciB8IG51bGw+IHtcbiAgICB0cnkge1xuICAgICAgLy8gUGxhaW4gc3RyaW5nIGZldGNoKCkgd29ya3MgaW5zaWRlIHRoZSBibG9iOiBwcmV2aWV3IGlmcmFtZSBicmlkZ2UuXG4gICAgICBjb25zdCByZXMgPSBhd2FpdCBmZXRjaChTdHJpbmcodXJsKSk7XG4gICAgICBpZiAoIXJlcy5vaykgcmV0dXJuIG51bGw7XG4gICAgICByZXR1cm4gYXdhaXQgcmVzLmFycmF5QnVmZmVyKCk7XG4gICAgfSBjYXRjaCB7XG4gICAgICByZXR1cm4gbnVsbDtcbiAgICB9XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiByZXNvbHZlQnVmZmVyKGtleU9yVXJsOiBzdHJpbmcpOiBQcm9taXNlPEF1ZGlvQnVmZmVyIHwgbnVsbD4ge1xuICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgY29uc3QgY2FjaGVkID0gZGVjb2RlZC5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChjYWNoZWQpIHJldHVybiBjYWNoZWQ7XG4gICAgY29uc3QgaW5mbGlnaHQgPSBwZW5kaW5nRGVjb2Rlcy5nZXQoa2V5T3JVcmwpO1xuICAgIGlmIChpbmZsaWdodCkgcmV0dXJuIGluZmxpZ2h0O1xuXG4gICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICB0cnkge1xuICAgICAgICBjb25zdCBwZW5kaW5nTG9hZCA9IHBlbmRpbmdMb2Fkcy5nZXQoa2V5T3JVcmwpO1xuICAgICAgICBpZiAocGVuZGluZ0xvYWQpIHtcbiAgICAgICAgICBhd2FpdCBwZW5kaW5nTG9hZDtcbiAgICAgICAgICBpZiAoZGlzcG9zZWQpIHJldHVybiBudWxsO1xuICAgICAgICAgIGNvbnN0IGFmdGVyTG9hZCA9IGRlY29kZWQuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgICBpZiAoYWZ0ZXJMb2FkKSByZXR1cm4gYWZ0ZXJMb2FkO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGF1ZGlvQ3R4ID0gZW5zdXJlQ29udGV4dCgpO1xuICAgICAgICBpZiAoIWF1ZGlvQ3R4KSByZXR1cm4gbnVsbDtcbiAgICAgICAgbGV0IGJ5dGVzID0gcmF3Qnl0ZXMuZ2V0KGtleU9yVXJsKTtcbiAgICAgICAgaWYgKCFieXRlcykge1xuICAgICAgICAgIGlmIChyZWdpc3RlcmVkS2V5cy5oYXMoa2V5T3JVcmwpKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBjb25zdCBmZXRjaGVkID0gYXdhaXQgZmV0Y2hCeXRlcyhrZXlPclVybCk7XG4gICAgICAgICAgaWYgKCFmZXRjaGVkIHx8IGRpc3Bvc2VkKSByZXR1cm4gbnVsbDtcbiAgICAgICAgICBieXRlcyA9IGZldGNoZWQ7XG4gICAgICAgIH1cbiAgICAgICAgLy8gU2xpY2Ugc28gZGVjb2RlQXVkaW9EYXRhIGRldGFjaGluZyB0aGUgYnVmZmVyIGRvZXMgbm90IGNvcnJ1cHQgY2FjaGUuXG4gICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGF1ZGlvQ3R4LmRlY29kZUF1ZGlvRGF0YShieXRlcy5zbGljZSgwKSk7XG4gICAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIG51bGw7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIGRlY29kZWQuc2V0KGtleU9yVXJsLCBidWYpO1xuICAgICAgICByZXR1cm4gYnVmO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJhd0J5dGVzLmRlbGV0ZShrZXlPclVybCk7XG4gICAgICAgIHJldHVybiBudWxsO1xuICAgICAgfSBmaW5hbGx5IHtcbiAgICAgICAgcGVuZGluZ0RlY29kZXMuZGVsZXRlKGtleU9yVXJsKTtcbiAgICAgIH1cbiAgICB9KSgpO1xuICAgIHBlbmRpbmdEZWNvZGVzLnNldChrZXlPclVybCwgdGFzayk7XG4gICAgcmV0dXJuIHRhc2s7XG4gIH1cblxuICBmdW5jdGlvbiBzdG9wQmdtKGZhZGVNcyA9IDApOiB2b2lkIHtcbiAgICBiZ21HZW5lcmF0aW9uKys7XG4gICAgcGVuZGluZ0JnbSA9IG51bGw7XG4gICAgbG9hZGluZ0JnbUtleSA9IG51bGw7XG4gICAgaWYgKCFjdXJyZW50QmdtKSByZXR1cm47XG4gICAgY29uc3QgYWN0aXZlID0gY3VycmVudEJnbTtcbiAgICBjdXJyZW50QmdtID0gbnVsbDtcbiAgICB0cnkge1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgY3R4ICYmIGFjdGl2ZS5nYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUpIHtcbiAgICAgICAgY29uc3QgdCA9IGN0eC5jdXJyZW50VGltZTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5jYW5jZWxTY2hlZHVsZWRWYWx1ZXM/Lih0KTtcbiAgICAgICAgYWN0aXZlLmdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKGFjdGl2ZS5nYWluLmdhaW4udmFsdWUsIHQpO1xuICAgICAgICBhY3RpdmUuZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKDAsIHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgICAgYWN0aXZlLnNvdXJjZS5zdG9wKHQgKyBmYWRlTXMgLyAxMDAwKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFjdGl2ZS5zb3VyY2Uuc3RvcCgpO1xuICAgICAgfVxuICAgIH0gY2F0Y2gge1xuICAgICAgLy8gU291cmNlIG1heSBhbHJlYWR5IGhhdmUgZW5kZWQuXG4gICAgfVxuICB9XG5cbiAgZnVuY3Rpb24gc3RhcnRCZ21Ob3coa2V5OiBzdHJpbmcsIG9wdHM6IEJnbVBsYXlPcHRpb25zLCBnZW46IG51bWJlcik6IHZvaWQge1xuICAgIGxvYWRpbmdCZ21LZXkgPSBrZXk7XG4gICAgdm9pZCByZXNvbHZlQnVmZmVyKGtleSkudGhlbigoYnVmZmVyKSA9PiB7XG4gICAgICBpZiAoZ2VuID09PSBiZ21HZW5lcmF0aW9uICYmIGxvYWRpbmdCZ21LZXkgPT09IGtleSkge1xuICAgICAgICBsb2FkaW5nQmdtS2V5ID0gbnVsbDtcbiAgICAgIH1cbiAgICAgIGlmIChkaXNwb3NlZCB8fCBnZW4gIT09IGJnbUdlbmVyYXRpb24gfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFiZ21HYWluKSB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChjdHguc3RhdGUgPT09ICdzdXNwZW5kZWQnKSB7XG4gICAgICAgIHBlbmRpbmdCZ20gPSB7a2V5LCBvcHRzfTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgY29uc3Qgc291cmNlID0gY3R4LmNyZWF0ZUJ1ZmZlclNvdXJjZSgpO1xuICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICBjb25zdCB0YXJnZXRWb2wgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgc291cmNlLmJ1ZmZlciA9IGJ1ZmZlcjtcbiAgICAgIHNvdXJjZS5sb29wID0gb3B0cy5sb29wID8/IHRydWU7XG4gICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgIGdhaW4uY29ubmVjdChiZ21HYWluKTtcbiAgICAgIGNvbnN0IGZhZGVNcyA9IE1hdGgubWF4KDAsIG9wdHMuZmFkZU1zID8/IDApO1xuICAgICAgaWYgKGZhZGVNcyA+IDAgJiYgZ2Fpbi5nYWluLmxpbmVhclJhbXBUb1ZhbHVlQXRUaW1lKSB7XG4gICAgICAgIGNvbnN0IHQgPSBjdHguY3VycmVudFRpbWU7XG4gICAgICAgIGdhaW4uZ2Fpbi5zZXRWYWx1ZUF0VGltZT8uKDAsIHQpO1xuICAgICAgICBnYWluLmdhaW4ubGluZWFyUmFtcFRvVmFsdWVBdFRpbWUodGFyZ2V0Vm9sLCB0ICsgZmFkZU1zIC8gMTAwMCk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSB0YXJnZXRWb2w7XG4gICAgICB9XG4gICAgICBzb3VyY2Uub25lbmRlZCA9ICgpID0+IHtcbiAgICAgICAgaWYgKGN1cnJlbnRCZ20/LnNvdXJjZSA9PT0gc291cmNlKSB7XG4gICAgICAgICAgY3VycmVudEJnbSA9IG51bGw7XG4gICAgICAgIH1cbiAgICAgIH07XG4gICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIGN1cnJlbnRCZ20gPSB7a2V5LCBzb3VyY2UsIGdhaW59O1xuICAgIH0pO1xuICB9XG5cbiAgZnVuY3Rpb24gcGxheUJnbShrZXlPclVybDogc3RyaW5nLCBvcHRzOiBCZ21QbGF5T3B0aW9ucyA9IHt9KTogdm9pZCB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgaWYgKGN1cnJlbnRCZ20/LmtleSA9PT0ga2V5T3JVcmwgfHwgbG9hZGluZ0JnbUtleSA9PT0ga2V5T3JVcmwpIHJldHVybjtcbiAgICBzdG9wQmdtKG9wdHMuZmFkZU1zID8/IDApO1xuICAgIGNvbnN0IGdlbiA9ICsrYmdtR2VuZXJhdGlvbjtcbiAgICBjb25zdCBhdWRpb0N0eCA9IGVuc3VyZUNvbnRleHQoKTtcbiAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJykge1xuICAgICAgcGVuZGluZ0JnbSA9IHtrZXk6IGtleU9yVXJsLCBvcHRzfTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgc3RhcnRCZ21Ob3coa2V5T3JVcmwsIG9wdHMsIGdlbik7XG4gIH1cblxuICBhc3luYyBmdW5jdGlvbiB1bmxvY2soKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgaWYgKGRpc3Bvc2VkKSByZXR1cm47XG4gICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgaWYgKCFhdWRpb0N0eCkgcmV0dXJuO1xuICAgIGlmIChhdWRpb0N0eC5zdGF0ZSA9PT0gJ3N1c3BlbmRlZCcpIHtcbiAgICAgIHRyeSB7XG4gICAgICAgIGF3YWl0IGF1ZGlvQ3R4LnJlc3VtZSgpO1xuICAgICAgfSBjYXRjaCB7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGF1ZGlvQ3R4LnN0YXRlID09PSAncnVubmluZycpIHtcbiAgICAgIGFib3J0LmFib3J0KCk7XG4gICAgICBpZiAocGVuZGluZ0JnbSAmJiAhZGlzcG9zZWQpIHtcbiAgICAgICAgY29uc3Qge2tleSwgb3B0c30gPSBwZW5kaW5nQmdtO1xuICAgICAgICBwZW5kaW5nQmdtID0gbnVsbDtcbiAgICAgICAgc3RhcnRCZ21Ob3coa2V5LCBvcHRzLCBiZ21HZW5lcmF0aW9uKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBjb25zdCBhYm9ydCA9IG5ldyBBYm9ydENvbnRyb2xsZXIoKTtcbiAgY29uc3Qgd2luID0gKGdsb2JhbFRoaXMgYXMge3dpbmRvdz86IFdpbmRvd30pLndpbmRvdztcbiAgaWYgKHdpbj8uYWRkRXZlbnRMaXN0ZW5lcikge1xuICAgIGNvbnN0IG9uR2VzdHVyZSA9ICgpID0+IHtcbiAgICAgIHZvaWQgdW5sb2NrKCk7XG4gICAgfTtcbiAgICB3aW4uYWRkRXZlbnRMaXN0ZW5lcigncG9pbnRlcmRvd24nLCBvbkdlc3R1cmUsIHtzaWduYWw6IGFib3J0LnNpZ25hbH0pO1xuICAgIHdpbi5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgb25HZXN0dXJlLCB7c2lnbmFsOiBhYm9ydC5zaWduYWx9KTtcbiAgfVxuXG4gIHJldHVybiB7XG4gICAgZ2V0IGNvbnRleHQoKSB7XG4gICAgICByZXR1cm4gY3R4O1xuICAgIH0sXG4gICAgZ2V0IGJnbUdhaW4oKSB7XG4gICAgICByZXR1cm4gYmdtR2FpbjtcbiAgICB9LFxuICAgIGdldCBzZnhHYWluKCkge1xuICAgICAgcmV0dXJuIHNmeEdhaW47XG4gICAgfSxcbiAgICB1bmxvY2ssXG4gICAgYXN5bmMgbG9hZCh0cmFja3MpIHtcbiAgICAgIGlmIChkaXNwb3NlZCkgcmV0dXJuIHtsb2FkZWQ6IFtdLCBmYWlsZWQ6IE9iamVjdC5rZXlzKHRyYWNrcyl9O1xuICAgICAgY29uc3QgbG9hZGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgY29uc3QgZmFpbGVkOiBzdHJpbmdbXSA9IFtdO1xuICAgICAgYXdhaXQgUHJvbWlzZS5hbGwoXG4gICAgICAgIE9iamVjdC5lbnRyaWVzKHRyYWNrcykubWFwKChba2V5LCB1cmxdKSA9PiB7XG4gICAgICAgICAgcmVnaXN0ZXJlZEtleXMuYWRkKGtleSk7XG4gICAgICAgICAgY29uc3QgdGFzayA9IChhc3luYyAoKSA9PiB7XG4gICAgICAgICAgICBjb25zdCBieXRlcyA9IGF3YWl0IGZldGNoQnl0ZXModXJsKTtcbiAgICAgICAgICAgIGlmICghYnl0ZXMgfHwgZGlzcG9zZWQpIHtcbiAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgaWYgKGN0eCkge1xuICAgICAgICAgICAgICB0cnkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGJ1ZiA9IGF3YWl0IGN0eC5kZWNvZGVBdWRpb0RhdGEoYnl0ZXMuc2xpY2UoMCkpO1xuICAgICAgICAgICAgICAgIGlmIChkaXNwb3NlZCkge1xuICAgICAgICAgICAgICAgICAgZmFpbGVkLnB1c2goa2V5KTtcbiAgICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgICAgZGVjb2RlZC5zZXQoa2V5LCBidWYpO1xuICAgICAgICAgICAgICAgIGxvYWRlZC5wdXNoKGtleSk7XG4gICAgICAgICAgICAgICAgcmV0dXJuO1xuICAgICAgICAgICAgICB9IGNhdGNoIHtcbiAgICAgICAgICAgICAgICBmYWlsZWQucHVzaChrZXkpO1xuICAgICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfVxuICAgICAgICAgICAgcmF3Qnl0ZXMuc2V0KGtleSwgYnl0ZXMpO1xuICAgICAgICAgICAgbG9hZGVkLnB1c2goa2V5KTtcbiAgICAgICAgICB9KSgpO1xuICAgICAgICAgIGNvbnN0IHRyYWNrZWQgPSB0YXNrLmZpbmFsbHkoKCkgPT4ge1xuICAgICAgICAgICAgaWYgKHBlbmRpbmdMb2Fkcy5nZXQoa2V5KSA9PT0gdHJhY2tlZCkge1xuICAgICAgICAgICAgICBwZW5kaW5nTG9hZHMuZGVsZXRlKGtleSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSk7XG4gICAgICAgICAgcGVuZGluZ0xvYWRzLnNldChrZXksIHRyYWNrZWQpO1xuICAgICAgICAgIHJldHVybiB0cmFja2VkO1xuICAgICAgICB9KSxcbiAgICAgICk7XG4gICAgICByZXR1cm4ge2xvYWRlZCwgZmFpbGVkfTtcbiAgICB9LFxuICAgIHBsYXlCZ20sXG4gICAgc3RvcEJnbSxcbiAgICBwbGF5U2Z4KGtleU9yVXJsLCBvcHRzID0ge30pIHtcbiAgICAgIGlmIChkaXNwb3NlZCB8fCBtdXRlZCkgcmV0dXJuO1xuICAgICAgY29uc3QgYXVkaW9DdHggPSBlbnN1cmVDb250ZXh0KCk7XG4gICAgICBpZiAoIWF1ZGlvQ3R4IHx8IGF1ZGlvQ3R4LnN0YXRlID09PSAnc3VzcGVuZGVkJyB8fCAhc2Z4R2FpbikgcmV0dXJuO1xuICAgICAgY29uc3QgbWluR2FwID0gb3B0cy5taW5HYXBNcyA/PyBkZWZhdWx0U2Z4TWluR2FwTXM7XG4gICAgICBjb25zdCB0ID0gbm93KCk7XG4gICAgICBjb25zdCBwcmV2ID0gbGFzdFNmeEF0LmdldChrZXlPclVybCk7XG4gICAgICBpZiAobWluR2FwID4gMCAmJiBwcmV2ICE9PSB1bmRlZmluZWQgJiYgdCAtIHByZXYgPCBtaW5HYXApIHJldHVybjtcbiAgICAgIGxhc3RTZnhBdC5zZXQoa2V5T3JVcmwsIHQpO1xuXG4gICAgICB2b2lkIHJlc29sdmVCdWZmZXIoa2V5T3JVcmwpLnRoZW4oKGJ1ZmZlcikgPT4ge1xuICAgICAgICBpZiAoZGlzcG9zZWQgfHwgbXV0ZWQgfHwgIWJ1ZmZlciB8fCAhY3R4IHx8ICFzZnhHYWluKSByZXR1cm47XG4gICAgICAgIGNvbnN0IHNvdXJjZSA9IGN0eC5jcmVhdGVCdWZmZXJTb3VyY2UoKTtcbiAgICAgICAgY29uc3QgZ2FpbiA9IGN0eC5jcmVhdGVHYWluKCk7XG4gICAgICAgIHNvdXJjZS5idWZmZXIgPSBidWZmZXI7XG4gICAgICAgIGNvbnN0IGJhc2VSYXRlID0gb3B0cy5yYXRlID8/IDE7XG4gICAgICAgIGNvbnN0IGppdHRlciA9IG9wdHMuaml0dGVyID8/IDA7XG4gICAgICAgIGlmIChzb3VyY2UucGxheWJhY2tSYXRlKSB7XG4gICAgICAgICAgc291cmNlLnBsYXliYWNrUmF0ZS52YWx1ZSA9XG4gICAgICAgICAgICBqaXR0ZXIgPiAwXG4gICAgICAgICAgICAgID8gTWF0aC5tYXgoMC4yNSwgYmFzZVJhdGUgKyAoTWF0aC5yYW5kb20oKSAqIDIgLSAxKSAqIGppdHRlcilcbiAgICAgICAgICAgICAgOiBiYXNlUmF0ZTtcbiAgICAgICAgfVxuICAgICAgICBnYWluLmdhaW4udmFsdWUgPSBjbGFtcDAxKG9wdHMudm9sdW1lID8/IDEpO1xuICAgICAgICBzb3VyY2UuY29ubmVjdChnYWluKTtcbiAgICAgICAgZ2Fpbi5jb25uZWN0KHNmeEdhaW4pO1xuICAgICAgICBzb3VyY2Uuc3RhcnQoKTtcbiAgICAgIH0pO1xuICAgIH0sXG4gICAgc2V0TXV0ZWQobmV4dCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSBCb29sZWFuKG5leHQpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgICBpZiAobXV0ZVN0b3JhZ2VLZXkpIHdyaXRlU2F2ZWRNdXRlKG11dGVTdG9yYWdlS2V5LCBtdXRlZCk7XG4gICAgfSxcbiAgICB0b2dnbGVNdXRlKCkge1xuICAgICAgbXV0ZUV4cGxpY2l0bHlTZXQgPSB0cnVlO1xuICAgICAgbXV0ZWQgPSAhbXV0ZWQ7XG4gICAgICBzeW5jR2FpbnMoKTtcbiAgICAgIGlmIChtdXRlU3RvcmFnZUtleSkgd3JpdGVTYXZlZE11dGUobXV0ZVN0b3JhZ2VLZXksIG11dGVkKTtcbiAgICAgIHJldHVybiBtdXRlZDtcbiAgICB9LFxuICAgIGlzTXV0ZWQ6ICgpID0+IG11dGVkLFxuICAgIHNldEJnbVZvbHVtZSh2b2x1bWUpIHtcbiAgICAgIGJnbVZvbHVtZSA9IGNsYW1wMDEodm9sdW1lKTtcbiAgICAgIHN5bmNHYWlucygpO1xuICAgIH0sXG4gICAgc2V0U2Z4Vm9sdW1lKHZvbHVtZSkge1xuICAgICAgc2Z4Vm9sdW1lID0gY2xhbXAwMSh2b2x1bWUpO1xuICAgICAgc3luY0dhaW5zKCk7XG4gICAgfSxcbiAgICBkaXNwb3NlKCkge1xuICAgICAgZGlzcG9zZWQgPSB0cnVlO1xuICAgICAgc3RvcEJnbSgpO1xuICAgICAgYWJvcnQuYWJvcnQoKTtcbiAgICAgIGNvbnN0IHRvQ2xvc2UgPSBjdHg7XG4gICAgICBjdHggPSBudWxsO1xuICAgICAgbWFzdGVyR2FpbiA9IG51bGw7XG4gICAgICBiZ21HYWluID0gbnVsbDtcbiAgICAgIHNmeEdhaW4gPSBudWxsO1xuICAgICAgdm9pZCB0b0Nsb3NlPy5jbG9zZT8uKCkuY2F0Y2goKCkgPT4ge30pO1xuICAgIH0sXG4gIH07XG59XG4iLCAiaW1wb3J0ICogYXMgVEhSRUUgZnJvbSAndGhyZWUnO1xuaW1wb3J0IHtcbiAgQVJUSUZBQ1RTLFxuICBESUZGSUNVTFRZX1NFVFRJTkdTLFxuICBnZXRPd25lckNvbG9yQ3NzLFxuICBJU0xBTkRfREVGUyxcbiAgTUFYX0FJX0NBUFRBSU5TLFxuICBNQVhfRVNDT1JUX1NISVBTLFxuICBNRVJDSEFOVF9ERUZTLFxuICBURUFNX0hFWCxcbiAgV09STERfSEFMRl9TSVpFLFxufSBmcm9tICcuL2NvbnN0YW50cyc7XG5pbXBvcnQgdHlwZSB7IEdhbWVTaW11bGF0aW9uIH0gZnJvbSAnLi9zaW11bGF0aW9uJztcbmltcG9ydCB0eXBlIHsgQUlEaWZmaWN1bHR5LCBBcnRpZmFjdElkIH0gZnJvbSAnLi90eXBlcyc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgSHVkQ2FsbGJhY2tzIHtcbiAgb25TdGFydDogKFxuICAgIHAxTmFtZTogc3RyaW5nLFxuICAgIHAyTmFtZTogc3RyaW5nLFxuICAgIGFpQ291bnQ6IG51bWJlcixcbiAgICBkaWZmaWN1bHR5OiBBSURpZmZpY3VsdHksXG4gICAgcGxheWVyQ291bnQ6IDEgfCAyLFxuICApID0+IHZvaWQ7XG4gIG9uUmVzdGFydDogKCkgPT4gdm9pZDtcbiAgb25SZXR1cm5Ub1RpdGxlOiAoKSA9PiB2b2lkO1xuICBvblRvZ2dsZU11dGU6ICgpID0+IGJvb2xlYW47XG4gIG9uQWN0aW9uOiAoXG4gICAgcGxheWVySWQ6IDAgfCAxLFxuICAgIGFjdGlvbjogJ3ByaW1hcnknIHwgJ3RyYWRlQ29sbGVjdCcgfCAnc2Vjb25kYXJ5JyB8ICdmZWVkJyB8ICdkcmluaycgfCAncmVwYWlyJyB8ICdsb2NrJyxcbiAgKSA9PiB2b2lkO1xufVxuXG5jb25zdCBESUZGX0RFU0NSSVBUSU9OUzogUmVjb3JkPEFJRGlmZmljdWx0eSwgc3RyaW5nPiA9IHtcbiAgZWFzeTogJ01vc3RseSB3ZWFrZXIgQUkgY3Jld3MgXHUyMDIyIDMgc3Rvcm1zIFx1MjAyMiA4IHNlYSBtb25zdGVycyBcdTIwMjIgRm9yZ2l2aW5nIGNyZXcgbW9vZC4nLFxuICBtb2RlcmF0ZTogJ0JhbGFuY2VkIEFJIGZsZWV0IFx1MjAyMiA0IGR5bmFtaWMgc3Rvcm1zIFx1MjAyMiAxMSBzZWEgbW9uc3RlcnMuJyxcbiAgY29tcGV0aXRpdmU6ICdNb3N0bHkgc3Ryb25nIEFJIGNyZXdzIFx1MjAyMiA2IGZpZXJjZSBzdG9ybXMgXHUyMDIyIDE1IG1vbnN0ZXJzIFx1MjAyMiBIYXJzaCBtb29kIGRyYWluLicsXG59O1xuXG5jb25zdCBBUlRJRkFDVF9JQ09OUzogUmVjb3JkPEFydGlmYWN0SWQsIHN0cmluZz4gPSB7XG4gIHN3aWZ0X3dpbmQ6XG4gICAgJzxzdmcgdmlld0JveD1cIjAgMCAyNCAyNFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiPjxjaXJjbGUgY3g9XCIxMlwiIGN5PVwiMTJcIiByPVwiOVwiLz48cG9seWdvbiBwb2ludHM9XCIxNi4yIDcuOCAxNC4xIDE0LjEgNy44IDE2LjIgOS45IDkuOSAxNi4yIDcuOFwiIGZpbGw9XCJjdXJyZW50Q29sb3JcIi8+PC9zdmc+JyxcbiAga3Jha2VuX2Nhbm5vbjpcbiAgICAnPHN2ZyB2aWV3Qm94PVwiMCAwIDI0IDI0XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCI+PGNpcmNsZSBjeD1cIjExXCIgY3k9XCIxM1wiIHI9XCI2XCIgZmlsbD1cImN1cnJlbnRDb2xvclwiIGZpbGwtb3BhY2l0eT1cIjAuMjVcIi8+PHBhdGggZD1cIk0xNiA4bDQtNE0xOCA0aDN2M003IDE3bC0zIDNcIi8+PC9zdmc+JyxcbiAgYm90dG9tbGVzc19ydW06XG4gICAgJzxzdmcgdmlld0JveD1cIjAgMCAyNCAyNFwiIGZpbGw9XCJub25lXCIgc3Ryb2tlPVwiY3VycmVudENvbG9yXCIgc3Ryb2tlLXdpZHRoPVwiMlwiPjxlbGxpcHNlIGN4PVwiMTJcIiBjeT1cIjVcIiByeD1cIjZcIiByeT1cIjIuNVwiLz48cGF0aCBkPVwiTTYgNXYxNGMwIDEuNCAyLjcgMi41IDYgMi41czYtMS4xIDYtMi41VjVcIi8+PHBhdGggZD1cIk02IDEyYzAgMS40IDIuNyAyLjUgNiAyLjVzNi0xLjEgNi0yLjVcIi8+PC9zdmc+JyxcbiAgc2lyZW5faHVsbDpcbiAgICAnPHN2ZyB2aWV3Qm94PVwiMCAwIDI0IDI0XCIgZmlsbD1cIm5vbmVcIiBzdHJva2U9XCJjdXJyZW50Q29sb3JcIiBzdHJva2Utd2lkdGg9XCIyXCI+PHBhdGggZD1cIk0xMiAzbDggMy41djUuNWMwIDQuOC0zLjQgOC4yLTggOS41LTQuNi0xLjMtOC00LjctOC05LjVWNi41TDEyIDN6XCIgZmlsbD1cImN1cnJlbnRDb2xvclwiIGZpbGwtb3BhY2l0eT1cIjAuMjVcIi8+PC9zdmc+Jyxcbn07XG5cbmludGVyZmFjZSBQb29sZWRCYWRnZSB7XG4gIGVsOiBIVE1MRGl2RWxlbWVudDtcbiAgZG90OiBIVE1MU3BhbkVsZW1lbnQ7XG4gIHRleHQ6IEhUTUxTcGFuRWxlbWVudDtcbiAgcmVsb2FkV3JhcD86IEhUTUxEaXZFbGVtZW50O1xuICByZWxvYWRGaWxsPzogSFRNTERpdkVsZW1lbnQ7XG4gIHJlbG9hZFRleHQ/OiBIVE1MU3BhbkVsZW1lbnQ7XG4gIGxhc3RUZXh0OiBzdHJpbmc7XG4gIGxhc3RDb2xvcjogc3RyaW5nO1xuICBsYXN0UmFpZGluZzogYm9vbGVhbjtcbiAgbGFzdExvY2tlZDogYm9vbGVhbjtcbiAgdmlzaWJsZTogYm9vbGVhbjtcbn1cblxuZXhwb3J0IGNsYXNzIEdhbWVIdWQge1xuICBwcml2YXRlIHRpdGxlT3ZlcmxheSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd0aXRsZS1vdmVybGF5JykhO1xuICBwcml2YXRlIGh1ZE92ZXJsYXkgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaHVkLW92ZXJsYXknKSE7XG4gIHByaXZhdGUgaGVscE1vZGFsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2hlbHAtbW9kYWwnKSE7XG4gIHByaXZhdGUgZ2FtZW92ZXJPdmVybGF5ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dhbWVvdmVyLW92ZXJsYXknKSE7XG4gIHByaXZhdGUgYnRuU3RhcnQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLXN0YXJ0JykgYXMgSFRNTEJ1dHRvbkVsZW1lbnQ7XG4gIHByaXZhdGUgYnRuTXV0ZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tbXV0ZScpIGFzIEhUTUxCdXR0b25FbGVtZW50O1xuICBwcml2YXRlIGlucHV0UDEgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaW5wdXQtcDEnKSBhcyBIVE1MSW5wdXRFbGVtZW50O1xuICBwcml2YXRlIGlucHV0UDIgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnaW5wdXQtcDInKSBhcyBIVE1MSW5wdXRFbGVtZW50O1xuICBwcml2YXRlIGlucHV0QWlDb3VudCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdpbnB1dC1haS1jb3VudCcpIGFzIEhUTUxJbnB1dEVsZW1lbnQ7XG4gIHByaXZhdGUgYWlDb3VudFZhbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhaS1jb3VudC12YWwnKSE7XG4gIHByaXZhdGUgZGlmZkRlc2MgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZGlmZi1kZXNjJykhO1xuICBwcml2YXRlIHRpdGxlQ3Jlc3QgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndGl0bGUtY3Jlc3QnKSE7XG4gIHByaXZhdGUgY2FwdGFpbkdyaWQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnY2FwdGFpbi1ncmlkJykhO1xuICBwcml2YXRlIHAxU2V0dXBMYWJlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdwMS1zZXR1cC1sYWJlbCcpITtcbiAgcHJpdmF0ZSBoZWxwUDFUaXRsZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdoZWxwLXAxLXRpdGxlJykhO1xuICBwcml2YXRlIG1pbmltYXBDYW52YXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnbWluaW1hcC1jYW52YXMnKSBhcyBIVE1MQ2FudmFzRWxlbWVudDtcbiAgcHJpdmF0ZSBtaW5pbWFwQ3R4OiBDYW52YXNSZW5kZXJpbmdDb250ZXh0MkQ7XG4gIHByaXZhdGUgc2VsZWN0ZWREaWZmaWN1bHR5OiBBSURpZmZpY3VsdHkgPSAnbW9kZXJhdGUnO1xuICBwcml2YXRlIHNlbGVjdGVkUGxheWVyQ291bnQ6IDEgfCAyID0gMjtcbiAgcHJpdmF0ZSBsYXN0U2NyZWVuID0gJyc7XG4gIHByaXZhdGUgbGFzdEFydGlmYWN0S2V5czogW3N0cmluZywgc3RyaW5nXSA9IFsnJywgJyddO1xuXG4gIC8vIFBvb2xlZCB3b3JsZC1zcGFjZSBjcmV3IGJhZGdlcyBmb3IgZWFjaCB2aWV3cG9ydCAoTGVmdC9GdWxsPVAxLCBSaWdodD1QMilcbiAgcHJpdmF0ZSBiYWRnZVBvb2xzOiBbXG4gICAgeyBwbGF5ZXJzOiBQb29sZWRCYWRnZVtdOyBlc2NvcnRzOiBQb29sZWRCYWRnZVtdOyBhaXM6IFBvb2xlZEJhZGdlW107IG1lcmNoYW50czogUG9vbGVkQmFkZ2VbXTsgaXNsYW5kczogUG9vbGVkQmFkZ2VbXSB9LFxuICAgIHsgcGxheWVyczogUG9vbGVkQmFkZ2VbXTsgZXNjb3J0czogUG9vbGVkQmFkZ2VbXTsgYWlzOiBQb29sZWRCYWRnZVtdOyBtZXJjaGFudHM6IFBvb2xlZEJhZGdlW107IGlzbGFuZHM6IFBvb2xlZEJhZGdlW10gfSxcbiAgXTtcbiAgcHJpdmF0ZSBwcm9qVmVjID0gbmV3IFRIUkVFLlZlY3RvcjMoKTtcblxuICBjb25zdHJ1Y3Rvcihwcml2YXRlIGNhbGxiYWNrczogSHVkQ2FsbGJhY2tzKSB7XG4gICAgdGhpcy5taW5pbWFwQ3R4ID0gdGhpcy5taW5pbWFwQ2FudmFzLmdldENvbnRleHQoJzJkJykhO1xuXG4gICAgZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oJyNtb2RlLWdyb3VwIC5tb2RlLWJ0bicpLmZvckVhY2goKGJ0bikgPT4ge1xuICAgICAgYnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICBjb25zdCBtb2RlID0gTnVtYmVyKGJ0bi5kYXRhc2V0Lm1vZGUpID09PSAxID8gMSA6IDI7XG4gICAgICAgIHRoaXMuYXBwbHlQbGF5ZXJNb2RlVUkobW9kZSk7XG4gICAgICB9KTtcbiAgICB9KTtcblxuICAgIHRoaXMuaW5wdXRBaUNvdW50LmFkZEV2ZW50TGlzdGVuZXIoJ2lucHV0JywgKCkgPT4ge1xuICAgICAgY29uc3QgbiA9IE51bWJlcih0aGlzLmlucHV0QWlDb3VudC52YWx1ZSkgfHwgNDtcbiAgICAgIHRoaXMuYWlDb3VudFZhbC50ZXh0Q29udGVudCA9IGAke259ICR7biA9PT0gMSA/ICdSaXZhbCcgOiAnUml2YWxzJ31gO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQucXVlcnlTZWxlY3RvckFsbDxIVE1MQnV0dG9uRWxlbWVudD4oJyNkaWZmLWdyb3VwIC5kaWZmLWJ0bicpLmZvckVhY2goKGJ0bikgPT4ge1xuICAgICAgYnRuLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgICBjb25zdCBkID0gYnRuLmRhdGFzZXQuZGlmZiBhcyBBSURpZmZpY3VsdHk7XG4gICAgICAgIGlmICghZCB8fCAhKGQgaW4gRElGRklDVUxUWV9TRVRUSU5HUykpIHJldHVybjtcbiAgICAgICAgdGhpcy5zZWxlY3RlZERpZmZpY3VsdHkgPSBkO1xuICAgICAgICBkb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsPEhUTUxCdXR0b25FbGVtZW50PignI2RpZmYtZ3JvdXAgLmRpZmYtYnRuJykuZm9yRWFjaCgoYikgPT4ge1xuICAgICAgICAgIGIuY2xhc3NMaXN0LnRvZ2dsZSgnYWN0aXZlJywgYiA9PT0gYnRuKTtcbiAgICAgICAgfSk7XG4gICAgICAgIHRoaXMuZGlmZkRlc2MudGV4dENvbnRlbnQgPSBESUZGX0RFU0NSSVBUSU9OU1tkXTtcbiAgICAgIH0pO1xuICAgIH0pO1xuXG4gICAgdGhpcy5idG5TdGFydC5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIGlmICh0aGlzLmJ0blN0YXJ0LmRpc2FibGVkKSByZXR1cm47XG4gICAgICBjb25zdCBhaUNvdW50ID0gTWF0aC5tYXgoMSwgTWF0aC5taW4oTUFYX0FJX0NBUFRBSU5TLCBOdW1iZXIodGhpcy5pbnB1dEFpQ291bnQudmFsdWUpIHx8IDQpKTtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uU3RhcnQoXG4gICAgICAgIHRoaXMuaW5wdXRQMS52YWx1ZSxcbiAgICAgICAgdGhpcy5pbnB1dFAyLnZhbHVlLFxuICAgICAgICBhaUNvdW50LFxuICAgICAgICB0aGlzLnNlbGVjdGVkRGlmZmljdWx0eSxcbiAgICAgICAgdGhpcy5zZWxlY3RlZFBsYXllckNvdW50LFxuICAgICAgKTtcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4tcmVzdGFydCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHtcbiAgICAgIHRoaXMuY2FsbGJhY2tzLm9uUmVzdGFydCgpO1xuICAgIH0pO1xuXG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2J0bi1tZW51Jyk/LmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgKCkgPT4ge1xuICAgICAgdGhpcy5jYWxsYmFja3Mub25SZXR1cm5Ub1RpdGxlKCk7XG4gICAgfSk7XG5cbiAgICB0aGlzLmJ0bk11dGUuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICBjb25zdCBtdXRlZCA9IHRoaXMuY2FsbGJhY2tzLm9uVG9nZ2xlTXV0ZSgpO1xuICAgICAgdGhpcy5idG5NdXRlLnRleHRDb250ZW50ID0gbXV0ZWQgPyAnU291bmQ6IE9mZicgOiAnU291bmQ6IE9uJztcbiAgICB9KTtcblxuICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdidG4taGVscCcpIS5hZGRFdmVudExpc3RlbmVyKCdjbGljaycsICgpID0+IHRoaXMudG9nZ2xlSGVscCgpKTtcbiAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYnRuLWNsb3NlLWhlbHAnKSEuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB0aGlzLnRvZ2dsZUhlbHAoZmFsc2UpKTtcblxuICAgIC8vIEFjdGlvbiBiYXIgYnV0dG9uc1xuICAgIGRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGw8SFRNTEJ1dHRvbkVsZW1lbnQ+KCdbZGF0YS1hY3RdJykuZm9yRWFjaCgoYnRuKSA9PiB7XG4gICAgICBidG4uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7XG4gICAgICAgIGNvbnN0IHBpZCA9IE51bWJlcihidG4uZGF0YXNldC5wKSBhcyAwIHwgMTtcbiAgICAgICAgY29uc3QgYWN0ID0gYnRuLmRhdGFzZXQuYWN0IGFzICdwcmltYXJ5JyB8ICd0cmFkZUNvbGxlY3QnIHwgJ3NlY29uZGFyeScgfCAnZmVlZCcgfCAnZHJpbmsnIHwgJ3JlcGFpcicgfCAnbG9jayc7XG4gICAgICAgIHRoaXMuY2FsbGJhY2tzLm9uQWN0aW9uKHBpZCwgYWN0KTtcbiAgICAgIH0pO1xuICAgIH0pO1xuXG4gICAgLy8gQnVpbGQgcG9vbGVkIGNyZXcgY291bnQgYmFkZ2VzIGZvciBib3RoIHZpZXdwb3J0c1xuICAgIGNvbnN0IGNvbnRhaW5lcjAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnd29ybGQtbGFiZWxzLXAxJykhO1xuICAgIGNvbnN0IGNvbnRhaW5lcjEgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnd29ybGQtbGFiZWxzLXAyJykhO1xuICAgIHRoaXMuYmFkZ2VQb29scyA9IFt0aGlzLmNyZWF0ZUJhZGdlUG9vbChjb250YWluZXIwKSwgdGhpcy5jcmVhdGVCYWRnZVBvb2woY29udGFpbmVyMSldO1xuICB9XG5cbiAgcHJpdmF0ZSBhcHBseVBsYXllck1vZGVVSShtb2RlOiAxIHwgMik6IHZvaWQge1xuICAgIHRoaXMuc2VsZWN0ZWRQbGF5ZXJDb3VudCA9IG1vZGU7XG4gICAgY29uc3QgaXNTaW5nbGUgPSBtb2RlID09PSAxO1xuICAgIGRvY3VtZW50LnF1ZXJ5U2VsZWN0b3JBbGw8SFRNTEJ1dHRvbkVsZW1lbnQ+KCcjbW9kZS1ncm91cCAubW9kZS1idG4nKS5mb3JFYWNoKChiKSA9PiB7XG4gICAgICBiLmNsYXNzTGlzdC50b2dnbGUoJ2FjdGl2ZScsIE51bWJlcihiLmRhdGFzZXQubW9kZSkgPT09IG1vZGUpO1xuICAgIH0pO1xuICAgIHRoaXMuY2FwdGFpbkdyaWQuY2xhc3NMaXN0LnRvZ2dsZSgnc2luZ2xlLXBsYXllcicsIGlzU2luZ2xlKTtcbiAgICB0aGlzLnRpdGxlQ3Jlc3QudGV4dENvbnRlbnQgPSBpc1NpbmdsZSA/ICdNYXJpdGltZSBFbXBpcmUgXHUyMDIyIDEgUGxheWVyJyA6ICdNYXJpdGltZSBFbXBpcmUgXHUyMDIyIDIgUGxheWVycyc7XG4gICAgdGhpcy5wMVNldHVwTGFiZWwudGV4dENvbnRlbnQgPSBpc1NpbmdsZSA/ICdQbGF5ZXIgMScgOiAnUGxheWVyIDEgKExlZnQgU2NyZWVuKSc7XG4gIH1cblxuICBwcml2YXRlIGNyZWF0ZUJhZGdlKHBhcmVudDogSFRNTEVsZW1lbnQsIGV4dHJhQ2xhc3MgPSAnJywgd2l0aFJlbG9hZCA9IGZhbHNlKTogUG9vbGVkQmFkZ2Uge1xuICAgIGNvbnN0IGVsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgZWwuY2xhc3NOYW1lID0gZXh0cmFDbGFzcyA/IGBjcmV3LWJhZGdlICR7ZXh0cmFDbGFzc31gIDogJ2NyZXctYmFkZ2UnO1xuICAgIGNvbnN0IHRvcFJvdyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgIHRvcFJvdy5jbGFzc05hbWUgPSAnY2Itcm93JztcbiAgICBjb25zdCBkb3QgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgZG90LmNsYXNzTmFtZSA9ICdjYi1kb3QnO1xuICAgIGNvbnN0IHRleHQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgdG9wUm93LmFwcGVuZENoaWxkKGRvdCk7XG4gICAgdG9wUm93LmFwcGVuZENoaWxkKHRleHQpO1xuICAgIGVsLmFwcGVuZENoaWxkKHRvcFJvdyk7XG5cbiAgICBsZXQgcmVsb2FkV3JhcDogSFRNTERpdkVsZW1lbnQgfCB1bmRlZmluZWQ7XG4gICAgbGV0IHJlbG9hZEZpbGw6IEhUTUxEaXZFbGVtZW50IHwgdW5kZWZpbmVkO1xuICAgIGxldCByZWxvYWRUZXh0OiBIVE1MU3BhbkVsZW1lbnQgfCB1bmRlZmluZWQ7XG4gICAgaWYgKHdpdGhSZWxvYWQpIHtcbiAgICAgIHJlbG9hZFdyYXAgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdkaXYnKTtcbiAgICAgIHJlbG9hZFdyYXAuY2xhc3NOYW1lID0gJ2JhZGdlLXJlbG9hZCc7XG4gICAgICBjb25zdCB0cmFjayA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgICAgdHJhY2suY2xhc3NOYW1lID0gJ2JhZGdlLXJlbG9hZC10cmFjayc7XG4gICAgICByZWxvYWRGaWxsID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgnZGl2Jyk7XG4gICAgICByZWxvYWRGaWxsLmNsYXNzTmFtZSA9ICdiYWRnZS1yZWxvYWQtZmlsbCc7XG4gICAgICB0cmFjay5hcHBlbmRDaGlsZChyZWxvYWRGaWxsKTtcbiAgICAgIHJlbG9hZFRleHQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCdzcGFuJyk7XG4gICAgICByZWxvYWRUZXh0LmNsYXNzTmFtZSA9ICdiYWRnZS1yZWxvYWQtdGV4dCc7XG4gICAgICByZWxvYWRXcmFwLmFwcGVuZENoaWxkKHRyYWNrKTtcbiAgICAgIHJlbG9hZFdyYXAuYXBwZW5kQ2hpbGQocmVsb2FkVGV4dCk7XG4gICAgICBlbC5hcHBlbmRDaGlsZChyZWxvYWRXcmFwKTtcbiAgICB9XG5cbiAgICBwYXJlbnQuYXBwZW5kQ2hpbGQoZWwpO1xuICAgIHJldHVybiB7XG4gICAgICBlbCxcbiAgICAgIGRvdCxcbiAgICAgIHRleHQsXG4gICAgICByZWxvYWRXcmFwLFxuICAgICAgcmVsb2FkRmlsbCxcbiAgICAgIHJlbG9hZFRleHQsXG4gICAgICBsYXN0VGV4dDogJycsXG4gICAgICBsYXN0Q29sb3I6ICcnLFxuICAgICAgbGFzdFJhaWRpbmc6IGZhbHNlLFxuICAgICAgbGFzdExvY2tlZDogZmFsc2UsXG4gICAgICB2aXNpYmxlOiBmYWxzZSxcbiAgICB9O1xuICB9XG5cbiAgcHJpdmF0ZSBjcmVhdGVCYWRnZVBvb2wocGFyZW50OiBIVE1MRWxlbWVudCkge1xuICAgIGNvbnN0IHBsYXllcnM6IFBvb2xlZEJhZGdlW10gPSBbXTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IDI7IGkrKykgcGxheWVycy5wdXNoKHRoaXMuY3JlYXRlQmFkZ2UocGFyZW50LCAncGxheWVyLXNoaXAnLCB0cnVlKSk7XG4gICAgY29uc3QgZXNjb3J0czogUG9vbGVkQmFkZ2VbXSA9IFtdO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX0VTQ09SVF9TSElQUyAqICgyICsgTUFYX0FJX0NBUFRBSU5TKTsgaSsrKSBlc2NvcnRzLnB1c2godGhpcy5jcmVhdGVCYWRnZShwYXJlbnQpKTtcbiAgICBjb25zdCBhaXM6IFBvb2xlZEJhZGdlW10gPSBbXTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IE1BWF9BSV9DQVBUQUlOUzsgaSsrKSBhaXMucHVzaCh0aGlzLmNyZWF0ZUJhZGdlKHBhcmVudCkpO1xuICAgIGNvbnN0IG1lcmNoYW50czogUG9vbGVkQmFkZ2VbXSA9IFtdO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUVSQ0hBTlRfREVGUy5sZW5ndGg7IGkrKykgbWVyY2hhbnRzLnB1c2godGhpcy5jcmVhdGVCYWRnZShwYXJlbnQsICdtZXJjaGFudCcpKTtcbiAgICBjb25zdCBpc2xhbmRzOiBQb29sZWRCYWRnZVtdID0gW107XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBJU0xBTkRfREVGUy5sZW5ndGg7IGkrKykgaXNsYW5kcy5wdXNoKHRoaXMuY3JlYXRlQmFkZ2UocGFyZW50KSk7XG4gICAgcmV0dXJuIHsgcGxheWVycywgZXNjb3J0cywgYWlzLCBtZXJjaGFudHMsIGlzbGFuZHMgfTtcbiAgfVxuXG4gIHByaXZhdGUgaGlkZUJhZGdlKGI6IFBvb2xlZEJhZGdlKTogdm9pZCB7XG4gICAgaWYgKGIudmlzaWJsZSkge1xuICAgICAgYi52aXNpYmxlID0gZmFsc2U7XG4gICAgICBiLmVsLnN0eWxlLmRpc3BsYXkgPSAnbm9uZSc7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBwbGFjZUJhZGdlKFxuICAgIGI6IFBvb2xlZEJhZGdlLFxuICAgIHd4OiBudW1iZXIsXG4gICAgd3k6IG51bWJlcixcbiAgICB3ejogbnVtYmVyLFxuICAgIGNhbTogVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmEsXG4gICAgdmlld1c6IG51bWJlcixcbiAgICB2aWV3SDogbnVtYmVyLFxuICAgIGxhYmVsOiBzdHJpbmcsXG4gICAgY29sb3JDc3M6IHN0cmluZyxcbiAgICByYWlkaW5nID0gZmFsc2UsXG4gICAgcmVsb2FkUmVtYWluaW5nID0gMCxcbiAgICByZWxvYWRNYXggPSAxLFxuICAgIGxvY2tlZCA9IGZhbHNlLFxuICApOiB2b2lkIHtcbiAgICBjb25zdCBkaXN0ID0gTWF0aC5oeXBvdCh3eCAtIGNhbS5wb3NpdGlvbi54LCB3eiAtIGNhbS5wb3NpdGlvbi56KTtcbiAgICBpZiAoZGlzdCA+IDE0Mikge1xuICAgICAgdGhpcy5oaWRlQmFkZ2UoYik7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdGhpcy5wcm9qVmVjLnNldCh3eCwgd3ksIHd6KS5wcm9qZWN0KGNhbSk7XG4gICAgaWYgKHRoaXMucHJvalZlYy56IDwgLTEgfHwgdGhpcy5wcm9qVmVjLnogPiAxKSB7XG4gICAgICB0aGlzLmhpZGVCYWRnZShiKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBzeCA9ICh0aGlzLnByb2pWZWMueCAqIDAuNSArIDAuNSkgKiB2aWV3VztcbiAgICBjb25zdCBzeSA9ICgtdGhpcy5wcm9qVmVjLnkgKiAwLjUgKyAwLjUpICogdmlld0g7XG5cbiAgICAvLyBLZWVwIGluc2lkZSB2aWV3cG9ydCBib3VuZHMgd2l0aCBzbWFsbCBtYXJnaW5cbiAgICBpZiAoc3ggPCAxNCB8fCBzeCA+IHZpZXdXIC0gMTQgfHwgc3kgPCA1MiB8fCBzeSA+IHZpZXdIIC0gNDIpIHtcbiAgICAgIHRoaXMuaGlkZUJhZGdlKGIpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGlmICghYi52aXNpYmxlKSB7XG4gICAgICBiLnZpc2libGUgPSB0cnVlO1xuICAgICAgYi5lbC5zdHlsZS5kaXNwbGF5ID0gJ2lubGluZS1mbGV4JztcbiAgICB9XG4gICAgaWYgKGIubGFzdFRleHQgIT09IGxhYmVsKSB7XG4gICAgICBiLmxhc3RUZXh0ID0gbGFiZWw7XG4gICAgICBiLnRleHQudGV4dENvbnRlbnQgPSBsYWJlbDtcbiAgICB9XG4gICAgaWYgKGIubGFzdENvbG9yICE9PSBjb2xvckNzcykge1xuICAgICAgYi5sYXN0Q29sb3IgPSBjb2xvckNzcztcbiAgICAgIGIuZWwuc3R5bGUuYm9yZGVyQ29sb3IgPSBjb2xvckNzcztcbiAgICAgIGIuZG90LnN0eWxlLmJhY2tncm91bmRDb2xvciA9IGNvbG9yQ3NzO1xuICAgIH1cbiAgICBpZiAoYi5sYXN0UmFpZGluZyAhPT0gcmFpZGluZykge1xuICAgICAgYi5sYXN0UmFpZGluZyA9IHJhaWRpbmc7XG4gICAgICBiLmVsLmNsYXNzTGlzdC50b2dnbGUoJ3JhaWRpbmcnLCByYWlkaW5nKTtcbiAgICB9XG4gICAgaWYgKGIubGFzdExvY2tlZCAhPT0gbG9ja2VkKSB7XG4gICAgICBiLmxhc3RMb2NrZWQgPSBsb2NrZWQ7XG4gICAgICBiLmVsLmNsYXNzTGlzdC50b2dnbGUoJ2xvY2tlZCcsIGxvY2tlZCk7XG4gICAgfVxuICAgIGlmIChiLnJlbG9hZFdyYXAgJiYgYi5yZWxvYWRGaWxsICYmIGIucmVsb2FkVGV4dCkge1xuICAgICAgaWYgKHJlbG9hZFJlbWFpbmluZyA+IDAuMDIgJiYgcmVsb2FkTWF4ID4gMCkge1xuICAgICAgICBjb25zdCBwY3QgPSBNYXRoLm1heCgwLCBNYXRoLm1pbigxMDAsICgxIC0gcmVsb2FkUmVtYWluaW5nIC8gcmVsb2FkTWF4KSAqIDEwMCkpO1xuICAgICAgICBiLnJlbG9hZFdyYXAuc3R5bGUuZGlzcGxheSA9ICdmbGV4JztcbiAgICAgICAgYi5yZWxvYWRGaWxsLnN0eWxlLndpZHRoID0gYCR7cGN0LnRvRml4ZWQoMSl9JWA7XG4gICAgICAgIGIucmVsb2FkVGV4dC50ZXh0Q29udGVudCA9IGBDYW5ub24gJHtyZWxvYWRSZW1haW5pbmcudG9GaXhlZCgxKX1zYDtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGIucmVsb2FkV3JhcC5zdHlsZS5kaXNwbGF5ID0gJ25vbmUnO1xuICAgICAgfVxuICAgIH1cbiAgICBiLmVsLnN0eWxlLnRyYW5zZm9ybSA9IGB0cmFuc2xhdGUzZCgke01hdGgucm91bmQoc3gpfXB4LCAke01hdGgucm91bmQoc3kpfXB4LCAwKSB0cmFuc2xhdGUoLTUwJSwgLTEwMCUpYDtcbiAgfVxuXG4gIHB1YmxpYyB1cGRhdGVXb3JsZEJhZGdlcyhcbiAgICBzaW06IEdhbWVTaW11bGF0aW9uLFxuICAgIGNhbWVyYXM6IFtUSFJFRS5QZXJzcGVjdGl2ZUNhbWVyYSwgVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmFdLFxuICAgIHdpZHRoOiBudW1iZXIsXG4gICAgaGVpZ2h0OiBudW1iZXIsXG4gICk6IHZvaWQge1xuICAgIGNvbnN0IGhpZGVQb29sID0gKHY6IDAgfCAxKSA9PiB7XG4gICAgICBjb25zdCBwb29sID0gdGhpcy5iYWRnZVBvb2xzW3ZdO1xuICAgICAgZm9yIChjb25zdCBiIG9mIHBvb2wucGxheWVycykgdGhpcy5oaWRlQmFkZ2UoYik7XG4gICAgICBmb3IgKGNvbnN0IGIgb2YgcG9vbC5lc2NvcnRzKSB0aGlzLmhpZGVCYWRnZShiKTtcbiAgICAgIGZvciAoY29uc3QgYiBvZiBwb29sLmFpcykgdGhpcy5oaWRlQmFkZ2UoYik7XG4gICAgICBmb3IgKGNvbnN0IGIgb2YgcG9vbC5tZXJjaGFudHMpIHRoaXMuaGlkZUJhZGdlKGIpO1xuICAgICAgZm9yIChjb25zdCBiIG9mIHBvb2wuaXNsYW5kcykgdGhpcy5oaWRlQmFkZ2UoYik7XG4gICAgfTtcblxuICAgIGlmIChzaW0uc2NyZWVuICE9PSAncGxheWluZycpIHtcbiAgICAgIGhpZGVQb29sKDApO1xuICAgICAgaGlkZVBvb2woMSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgY29uc3QgaXNTaW5nbGUgPSBzaW0ucGxheWVyQ291bnQgPT09IDE7XG4gICAgaWYgKGlzU2luZ2xlKSB7XG4gICAgICBoaWRlUG9vbCgxKTtcbiAgICB9XG5cbiAgICBjb25zdCBoYWxmVyA9IE1hdGguZmxvb3Iod2lkdGggKiAwLjUpO1xuICAgIGNvbnN0IHJpZ2h0VyA9IHdpZHRoIC0gaGFsZlc7XG4gICAgY29uc3Qgdmlld1dpZHRocyA9IGlzU2luZ2xlID8gW3dpZHRoLCAwXSA6IFtoYWxmVywgcmlnaHRXXTtcbiAgICBjb25zdCB2aWV3Q291bnQgPSBpc1NpbmdsZSA/IDEgOiAyO1xuXG4gICAgZm9yIChsZXQgdiA9IDA7IHYgPCB2aWV3Q291bnQ7IHYrKykge1xuICAgICAgY29uc3QgY2FtID0gY2FtZXJhc1t2XTtcbiAgICAgIGNvbnN0IHZ3ID0gdmlld1dpZHRoc1t2XTtcbiAgICAgIGNvbnN0IHBvb2wgPSB0aGlzLmJhZGdlUG9vbHNbdl07XG4gICAgICBjb25zdCB2aWV3ZXJMb2NrZWRPd25lciA9IHNpbS5wbGF5ZXJzW3YgYXMgMCB8IDFdLmxvY2tlZFRhcmdldE93bmVySWQ7XG5cbiAgICAgIC8vIEVuc3VyZSBwcm9qZWN0aW9uIG1hdHJpY2VzIG1hdGNoIGN1cnJlbnQgdmlld3BvcnRcbiAgICAgIGNhbS5hc3BlY3QgPSB2dyAvIE1hdGgubWF4KDEsIGhlaWdodCk7XG4gICAgICBjYW0udXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgICAgY2FtLnVwZGF0ZU1hdHJpeFdvcmxkKCk7XG5cbiAgICAgIC8vIDEuIFBsYXllciBzaGlwcyAoYWN0aXZlIHBsYXllcnMgb25seSlcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMjsgaSsrKSB7XG4gICAgICAgIGlmIChpID49IHNpbS5wbGF5ZXJDb3VudCkge1xuICAgICAgICAgIHRoaXMuaGlkZUJhZGdlKHBvb2wucGxheWVyc1tpXSk7XG4gICAgICAgICAgY29udGludWU7XG4gICAgICAgIH1cbiAgICAgICAgY29uc3QgcCA9IHNpbS5wbGF5ZXJzW2kgYXMgMCB8IDFdO1xuICAgICAgICBpZiAocC5zaW5raW5nKSB7XG4gICAgICAgICAgdGhpcy5oaWRlQmFkZ2UocG9vbC5wbGF5ZXJzW2ldKTtcbiAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuICAgICAgICBjb25zdCBhY3RpdmUgPSBzaW0uZ2V0QWN0aXZlQ3JldyhwKTtcbiAgICAgICAgY29uc3QgY3Jld1N0ciA9IGFjdGl2ZSA8IHAuY3JldyA/IGAke2FjdGl2ZX0vJHtwLmNyZXd9YCA6IGAke3AuY3Jld31gO1xuICAgICAgICBjb25zdCBpc0xvY2tlZCA9IGkgIT09IHYgJiYgdmlld2VyTG9ja2VkT3duZXIgPT09IHAuaWQ7XG4gICAgICAgIGNvbnN0IGxhYmVsID1cbiAgICAgICAgICBpID09PSB2XG4gICAgICAgICAgICA/IGBDcmV3ICR7Y3Jld1N0cn1gXG4gICAgICAgICAgICA6IGlzTG9ja2VkXG4gICAgICAgICAgICAgID8gYExPQ0tFRCBcdTIwMjIgJHtwLm5hbWV9IFx1MjAyMiAke2NyZXdTdHJ9YFxuICAgICAgICAgICAgICA6IGAke3AubmFtZX0gXHUyMDIyICR7Y3Jld1N0cn1gO1xuICAgICAgICB0aGlzLnBsYWNlQmFkZ2UoXG4gICAgICAgICAgcG9vbC5wbGF5ZXJzW2ldLFxuICAgICAgICAgIHAueCxcbiAgICAgICAgICA2LjggKyBwLndhdmVIZWF2ZSxcbiAgICAgICAgICBwLnosXG4gICAgICAgICAgY2FtLFxuICAgICAgICAgIHZ3LFxuICAgICAgICAgIGhlaWdodCxcbiAgICAgICAgICBsYWJlbCxcbiAgICAgICAgICBURUFNX0hFWFtpXSxcbiAgICAgICAgICBwLmFjdGl2ZVJhaWRJc2xhbmRJZCAhPT0gbnVsbCxcbiAgICAgICAgICBpID09PSB2ID8gcC5jYW5ub25Db29sZG93biA6IDAsXG4gICAgICAgICAgcC5jYW5ub25Db29sZG93bk1heCxcbiAgICAgICAgICBpc0xvY2tlZCxcbiAgICAgICAgKTtcbiAgICAgIH1cblxuICAgICAgLy8gMS41LiBDYXB0dXJlZCBFc2NvcnQgU2hpcHNcbiAgICAgIGNvbnN0IGFjdGl2ZUVzY29ydHMgPSBzaW0uZXNjb3J0cy5maWx0ZXIoKGUpID0+IGUuaHAgPiAwKTtcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcG9vbC5lc2NvcnRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IGVzYyA9IGFjdGl2ZUVzY29ydHNbaV07XG4gICAgICAgIGNvbnN0IGJhZGdlID0gcG9vbC5lc2NvcnRzW2ldO1xuICAgICAgICBpZiAoIWVzYykge1xuICAgICAgICAgIHRoaXMuaGlkZUJhZGdlKGJhZGdlKTtcbiAgICAgICAgICBjb250aW51ZTtcbiAgICAgICAgfVxuICAgICAgICB0aGlzLnBsYWNlQmFkZ2UoXG4gICAgICAgICAgYmFkZ2UsXG4gICAgICAgICAgZXNjLngsXG4gICAgICAgICAgNS44ICsgZXNjLndhdmVIZWF2ZSxcbiAgICAgICAgICBlc2MueixcbiAgICAgICAgICBjYW0sXG4gICAgICAgICAgdncsXG4gICAgICAgICAgaGVpZ2h0LFxuICAgICAgICAgIGAke2VzYy5uYW1lfWAsXG4gICAgICAgICAgZ2V0T3duZXJDb2xvckNzcyhlc2Mub3duZXJJZCksXG4gICAgICAgICAgZmFsc2UsXG4gICAgICAgICk7XG4gICAgICB9XG5cbiAgICAgIC8vIDIuIEFJIFJpdmFsIENhcHRhaW4gU2hpcHNcbiAgICAgIGZvciAobGV0IGkgPSAwOyBpIDwgcG9vbC5haXMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3QgYWkgPSBzaW0uYWlDYXB0YWluc1tpXTtcbiAgICAgICAgY29uc3QgYmFkZ2UgPSBwb29sLmFpc1tpXTtcbiAgICAgICAgaWYgKCFhaSB8fCBhaS5yZXNwYXduVGltZXIgPiAwKSB7XG4gICAgICAgICAgdGhpcy5oaWRlQmFkZ2UoYmFkZ2UpO1xuICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICB9XG4gICAgICAgIGNvbnN0IGlzTG9ja2VkID0gdmlld2VyTG9ja2VkT3duZXIgPT09IGFpLm93bmVySWQ7XG4gICAgICAgIGNvbnN0IGxhYmVsID0gaXNMb2NrZWRcbiAgICAgICAgICA/IGBMT0NLRUQgXHUyMDIyICR7YWkubmFtZX0gXHUyMDIyIEhQICR7TWF0aC5yb3VuZChhaS5ocCl9IFx1MjAyMiBDcmV3ICR7YWkuY3Jld31gXG4gICAgICAgICAgOiBgJHthaS5uYW1lfSBcdTIwMjIgQ3JldyAke2FpLmNyZXd9YDtcbiAgICAgICAgdGhpcy5wbGFjZUJhZGdlKFxuICAgICAgICAgIGJhZGdlLFxuICAgICAgICAgIGFpLngsXG4gICAgICAgICAgNi41ICsgYWkud2F2ZUhlYXZlLFxuICAgICAgICAgIGFpLnosXG4gICAgICAgICAgY2FtLFxuICAgICAgICAgIHZ3LFxuICAgICAgICAgIGhlaWdodCxcbiAgICAgICAgICBsYWJlbCxcbiAgICAgICAgICBhaS5jb2xvckNzcyxcbiAgICAgICAgICBhaS5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwsXG4gICAgICAgICAgMCxcbiAgICAgICAgICAxLFxuICAgICAgICAgIGlzTG9ja2VkLFxuICAgICAgICApO1xuICAgICAgfVxuXG4gICAgICAvLyAzLiBSb2FtaW5nIE1lcmNoYW50IFNoaXBzXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNpbS5tZXJjaGFudHMubGVuZ3RoOyBpKyspIHtcbiAgICAgICAgY29uc3QgbXMgPSBzaW0ubWVyY2hhbnRzW2ldO1xuICAgICAgICBjb25zdCBiYWRnZSA9IHBvb2wubWVyY2hhbnRzW2ldO1xuICAgICAgICBpZiAoIWJhZGdlKSBjb250aW51ZTtcbiAgICAgICAgdGhpcy5wbGFjZUJhZGdlKFxuICAgICAgICAgIGJhZGdlLFxuICAgICAgICAgIG1zLngsXG4gICAgICAgICAgNi4yICsgbXMud2F2ZUhlYXZlLFxuICAgICAgICAgIG1zLnosXG4gICAgICAgICAgY2FtLFxuICAgICAgICAgIHZ3LFxuICAgICAgICAgIGhlaWdodCxcbiAgICAgICAgICBgTWVyY2hhbnQgXHUyMDIyIENyZXcgJHttcy5jcmV3fWAsXG4gICAgICAgICAgJyMyZWNjNzEnLFxuICAgICAgICAgIGZhbHNlLFxuICAgICAgICApO1xuICAgICAgfVxuXG4gICAgICAvLyA0LiBDb2xvbml6ZWQgJiBOZXV0cmFsIElzbGFuZHMgKEdhcnJpc29uIC8gQ3JldyBjb3VudHMpXG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNpbS5pc2xhbmRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgIGNvbnN0IGlzbCA9IHNpbS5pc2xhbmRzW2ldO1xuICAgICAgICBjb25zdCBiYWRnZSA9IHBvb2wuaXNsYW5kc1tpXTtcbiAgICAgICAgaWYgKCFiYWRnZSkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGNvbG9yID0gZ2V0T3duZXJDb2xvckNzcyhpc2wub3duZXIpO1xuICAgICAgICBjb25zdCBsYWJlbCA9XG4gICAgICAgICAgaXNsLm93bmVyID09PSAtMSAmJiBpc2wuZ2Fycmlzb24gPT09IDBcbiAgICAgICAgICAgID8gJ0ZyZWUgXHUyMDIyIENyZXcgMCdcbiAgICAgICAgICAgIDogYENyZXcgJHtpc2wuZ2Fycmlzb259YDtcbiAgICAgICAgdGhpcy5wbGFjZUJhZGdlKFxuICAgICAgICAgIGJhZGdlLFxuICAgICAgICAgIGlzbC54LFxuICAgICAgICAgIDcuNixcbiAgICAgICAgICBpc2wueixcbiAgICAgICAgICBjYW0sXG4gICAgICAgICAgdncsXG4gICAgICAgICAgaGVpZ2h0LFxuICAgICAgICAgIGxhYmVsLFxuICAgICAgICAgIGNvbG9yLFxuICAgICAgICAgIGlzbC51bmRlclJhaWRCeSAhPT0gbnVsbCxcbiAgICAgICAgKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwdWJsaWMgc2V0UmVhZHkoKTogdm9pZCB7XG4gICAgdGhpcy5idG5TdGFydC5kaXNhYmxlZCA9IGZhbHNlO1xuICAgIHRoaXMuYnRuU3RhcnQuZGF0YXNldC5nYXRlID0gJ3JlYWR5JztcbiAgICB0aGlzLmJ0blN0YXJ0LnRleHRDb250ZW50ID0gJ1N0YXJ0IEdhbWUnO1xuICB9XG5cbiAgcHVibGljIHRvZ2dsZUhlbHAoZm9yY2U/OiBib29sZWFuKTogdm9pZCB7XG4gICAgY29uc3Qgc2hvdyA9IGZvcmNlICE9PSB1bmRlZmluZWQgPyBmb3JjZSA6ICF0aGlzLmhlbHBNb2RhbC5jbGFzc0xpc3QuY29udGFpbnMoJ3Zpc2libGUnKTtcbiAgICB0aGlzLmhlbHBNb2RhbC5jbGFzc0xpc3QudG9nZ2xlKCd2aXNpYmxlJywgc2hvdyk7XG4gIH1cblxuICBwdWJsaWMgaXNIZWxwT3BlbigpOiBib29sZWFuIHtcbiAgICByZXR1cm4gdGhpcy5oZWxwTW9kYWwuY2xhc3NMaXN0LmNvbnRhaW5zKCd2aXNpYmxlJyk7XG4gIH1cblxuICBwdWJsaWMgc3Bhd25GbG9hdGluZ1RleHQocGxheWVySWQ6IDAgfCAxLCB0ZXh0OiBzdHJpbmcpOiB2b2lkIHtcbiAgICBjb25zdCBzdGFjayA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKHBsYXllcklkID09PSAwID8gJ3AxLWZsb2F0LXN0YWNrJyA6ICdwMi1mbG9hdC1zdGFjaycpO1xuICAgIGlmICghc3RhY2spIHJldHVybjtcbiAgICBjb25zdCBlbCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpO1xuICAgIGVsLmNsYXNzTmFtZSA9ICdmbG9hdC1wb3AnO1xuICAgIGVsLnRleHRDb250ZW50ID0gdGV4dDtcbiAgICBzdGFjay5hcHBlbmRDaGlsZChlbCk7XG4gICAgd2luZG93LnNldFRpbWVvdXQoKCkgPT4ge1xuICAgICAgZWwucmVtb3ZlKCk7XG4gICAgfSwgMjcwMCk7XG4gIH1cblxuICBwdWJsaWMgdXBkYXRlKHNpbTogR2FtZVNpbXVsYXRpb24pOiB2b2lkIHtcbiAgICBjb25zdCBpc1NpbmdsZSA9IHNpbS5wbGF5ZXJDb3VudCA9PT0gMTtcbiAgICB0aGlzLmh1ZE92ZXJsYXkuY2xhc3NMaXN0LnRvZ2dsZSgnc2luZ2xlLXBsYXllcicsIGlzU2luZ2xlKTtcbiAgICB0aGlzLmhlbHBNb2RhbC5jbGFzc0xpc3QudG9nZ2xlKCdzaW5nbGUtcGxheWVyJywgaXNTaW5nbGUpO1xuICAgIHRoaXMuaGVscFAxVGl0bGUudGV4dENvbnRlbnQgPSBpc1NpbmdsZSA/ICdQbGF5ZXIgMSBDb250cm9scycgOiAnUGxheWVyIDEgKExlZnQpJztcblxuICAgIGlmIChzaW0uc2NyZWVuICE9PSB0aGlzLmxhc3RTY3JlZW4pIHtcbiAgICAgIHRoaXMubGFzdFNjcmVlbiA9IHNpbS5zY3JlZW47XG4gICAgICB0aGlzLnRpdGxlT3ZlcmxheS5jbGFzc0xpc3QudG9nZ2xlKCdoaWRkZW4nLCBzaW0uc2NyZWVuICE9PSAndGl0bGUnKTtcbiAgICAgIHRoaXMuaHVkT3ZlcmxheS5jbGFzc0xpc3QudG9nZ2xlKCdhY3RpdmUnLCBzaW0uc2NyZWVuID09PSAncGxheWluZycpO1xuICAgICAgdGhpcy5nYW1lb3Zlck92ZXJsYXkuY2xhc3NMaXN0LnRvZ2dsZSgndmlzaWJsZScsIHNpbS5zY3JlZW4gPT09ICdnYW1lb3ZlcicpO1xuICAgICAgaWYgKHNpbS5zY3JlZW4gPT09ICdnYW1lb3ZlcicpIHtcbiAgICAgICAgdGhpcy5yZW5kZXJHYW1lT3ZlcihzaW0pO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmIChzaW0uc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcblxuICAgIC8vIFRvcCBzaGFyZWQgYmFyXG4gICAgY29uc3QgbWlucyA9IE1hdGguZmxvb3Ioc2ltLnRpbWVSZW1haW5pbmcgLyA2MCk7XG4gICAgY29uc3Qgc2VjcyA9IE1hdGguZmxvb3Ioc2ltLnRpbWVSZW1haW5pbmcgJSA2MCk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RvcC10aW1lcicpIS50ZXh0Q29udGVudCA9XG4gICAgICBgJHtTdHJpbmcobWlucykucGFkU3RhcnQoMiwgJzAnKX06JHtTdHJpbmcoc2VjcykucGFkU3RhcnQoMiwgJzAnKX1gO1xuICAgIGNvbnN0IGMwID0gc2ltLmdldE93bmVkSXNsYW5kQ291bnQoMCk7XG4gICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3RvcC1wMS1pc2xhbmRzJykhLnRleHRDb250ZW50ID0gYCR7YzB9ICR7YzAgPT09IDEgPyAnSXNsYW5kJyA6ICdJc2xhbmRzJ31gO1xuICAgIGlmICghaXNTaW5nbGUpIHtcbiAgICAgIGNvbnN0IGMxID0gc2ltLmdldE93bmVkSXNsYW5kQ291bnQoMSk7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgndG9wLXAyLWlzbGFuZHMnKSEudGV4dENvbnRlbnQgPSBgJHtjMX0gJHtjMSA9PT0gMSA/ICdJc2xhbmQnIDogJ0lzbGFuZHMnfWA7XG4gICAgfVxuXG4gICAgLy8gUGVyLXBsYXllciBwYW5lbHMgJiBzdG9ybSBhdG1vc3BoZXJlXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzaW0ucGxheWVyQ291bnQ7IGkrKykge1xuICAgICAgY29uc3QgcCA9IHNpbS5wbGF5ZXJzW2kgYXMgMCB8IDFdO1xuICAgICAgY29uc3QgcHJlZml4ID0gaSA9PT0gMCA/ICdwMScgOiAncDInO1xuICAgICAgY29uc3QgYWN0aXZlQ3JldyA9IHNpbS5nZXRBY3RpdmVDcmV3KHApO1xuXG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LW5hbWVgKSEudGV4dENvbnRlbnQgPSBwLm5hbWU7XG4gICAgICBjb25zdCBjcmV3TGFiZWwgPVxuICAgICAgICBhY3RpdmVDcmV3IDwgcC5jcmV3ID8gYENyZXc6ICR7YWN0aXZlQ3Jld30vJHtwLmNyZXd9YCA6IGBDcmV3OiAke3AuY3Jld31gO1xuICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1jcmV3YCkhLnRleHRDb250ZW50ID0gY3Jld0xhYmVsO1xuXG4gICAgICBjb25zdCBocFBjdCA9IE1hdGgucm91bmQoKHAuaHAgLyBwLm1heEhwKSAqIDEwMCk7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LWhwLXZhbGApIS50ZXh0Q29udGVudCA9IGAke01hdGgucm91bmQocC5ocCl9LyR7TWF0aC5yb3VuZChwLm1heEhwKX1gO1xuICAgICAgKGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGAke3ByZWZpeH0taHAtYmFyYCkgYXMgSFRNTEVsZW1lbnQpLnN0eWxlLndpZHRoID0gYCR7aHBQY3R9JWA7XG5cbiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGAke3ByZWZpeH0tZW4tdmFsYCkhLnRleHRDb250ZW50ID0gYCR7TWF0aC5yb3VuZChwLmVuZXJneSl9JWA7XG4gICAgICAoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1lbi1iYXJgKSBhcyBIVE1MRWxlbWVudCkuc3R5bGUud2lkdGggPSBgJHtNYXRoLnJvdW5kKHAuZW5lcmd5KX0lYDtcblxuICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1zYXQtdmFsYCkhLnRleHRDb250ZW50ID0gYCR7TWF0aC5yb3VuZChwLnNhdGlzZmFjdGlvbil9JWA7XG4gICAgICAoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1zYXQtYmFyYCkgYXMgSFRNTEVsZW1lbnQpLnN0eWxlLndpZHRoID0gYCR7TWF0aC5yb3VuZChwLnNhdGlzZmFjdGlvbil9JWA7XG5cbiAgICAgIC8vIENhbm5vbiByZWxvYWQgaW5kaWNhdG9yIChIVUQgYmFyICsgcHJpbWFyeSBidXR0b24gZmlsbClcbiAgICAgIGNvbnN0IGNhbm5vbldyYXAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LWNhbm5vbi13cmFwYCk7XG4gICAgICBjb25zdCBjYW5ub25WYWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LWNhbm5vbi12YWxgKTtcbiAgICAgIGNvbnN0IGNhbm5vbkJhciA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGAke3ByZWZpeH0tY2Fubm9uLWJhcmApIGFzIEhUTUxFbGVtZW50IHwgbnVsbDtcbiAgICAgIGNvbnN0IHByaW1hcnlCdG4gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXByaW1hcnktYnRuYCkgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICAgICAgY29uc3QgcmVsb2FkaW5nID0gcC5jYW5ub25Db29sZG93biA+IDAuMDIgJiYgcC5jYW5ub25Db29sZG93bk1heCA+IDA7XG4gICAgICBjb25zdCByZWxvYWRQY3QgPSByZWxvYWRpbmdcbiAgICAgICAgPyBNYXRoLm1heCgwLCBNYXRoLm1pbigxMDAsICgxIC0gcC5jYW5ub25Db29sZG93biAvIHAuY2Fubm9uQ29vbGRvd25NYXgpICogMTAwKSlcbiAgICAgICAgOiAxMDA7XG4gICAgICBpZiAoY2Fubm9uV3JhcCAmJiBjYW5ub25WYWwgJiYgY2Fubm9uQmFyKSB7XG4gICAgICAgIGNhbm5vbldyYXAuY2xhc3NMaXN0LnRvZ2dsZSgncmVsb2FkaW5nJywgcmVsb2FkaW5nKTtcbiAgICAgICAgY2Fubm9uV3JhcC5jbGFzc0xpc3QudG9nZ2xlKCdyZWFkeScsICFyZWxvYWRpbmcpO1xuICAgICAgICBjYW5ub25WYWwudGV4dENvbnRlbnQgPSByZWxvYWRpbmdcbiAgICAgICAgICA/IGBDYW5ub25zOiAke3AuY2Fubm9uQ29vbGRvd24udG9GaXhlZCgxKX1zYFxuICAgICAgICAgIDogJ0Nhbm5vbnM6IFJlYWR5JztcbiAgICAgICAgY2Fubm9uQmFyLnN0eWxlLndpZHRoID0gYCR7cmVsb2FkUGN0LnRvRml4ZWQoMSl9JWA7XG4gICAgICB9XG4gICAgICBpZiAocHJpbWFyeUJ0bikge1xuICAgICAgICBwcmltYXJ5QnRuLmNsYXNzTGlzdC50b2dnbGUoJ3JlbG9hZGluZycsIHJlbG9hZGluZyk7XG4gICAgICAgIHByaW1hcnlCdG4uc3R5bGUuc2V0UHJvcGVydHkoJy0tcmVsb2FkLXBjdCcsIGAke3JlbG9hZFBjdC50b0ZpeGVkKDEpfSVgKTtcbiAgICAgIH1cblxuICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1mb29kYCkhLnRleHRDb250ZW50ID0gYCR7TWF0aC5mbG9vcihwLmZvb2QpfWA7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LWRyaW5rc2ApIS50ZXh0Q29udGVudCA9IGAke01hdGguZmxvb3IocC5kcmlua3MpfWA7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXN1cHBsaWVzYCkhLnRleHRDb250ZW50ID0gYCR7TWF0aC5mbG9vcihwLnN1cHBsaWVzKX1gO1xuICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1nb2xkYCkhLnRleHRDb250ZW50ID0gYCR7TWF0aC5mbG9vcihwLmdvbGQpfWA7XG4gICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXNwZWVkYCkhLnRleHRDb250ZW50ID0gYEx2LiR7cC5zcGVlZExldmVsfWA7XG4gICAgICBjb25zdCBmbGVldEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1mbGVldGApO1xuICAgICAgaWYgKGZsZWV0RWwpIHtcbiAgICAgICAgZmxlZXRFbC50ZXh0Q29udGVudCA9IGAke3NpbS5nZXRQbGF5ZXJFc2NvcnRzKGkgYXMgMCB8IDEpLmxlbmd0aH0vJHtNQVhfRVNDT1JUX1NISVBTfWA7XG4gICAgICB9XG4gICAgICBjb25zdCBsb2NrQnRuID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1sb2NrLWJ0bmApO1xuICAgICAgaWYgKGxvY2tCdG4pIHtcbiAgICAgICAgbG9ja0J0bi5jbGFzc0xpc3QudG9nZ2xlKCdhY3RpdmUnLCBwLmxvY2tlZFRhcmdldE93bmVySWQgIT09IG51bGwpO1xuICAgICAgfVxuXG4gICAgICAvLyBTdG9ybSBhdG1vc3BoZXJlIHZpZ25ldHRlICYgdGFjdGljYWwgd2VhdGhlciBpbmRpY2F0b3JcbiAgICAgIGNvbnN0IHN0b3JtRnggPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXN0b3JtLWZ4YCkgYXMgSFRNTEVsZW1lbnQgfCBudWxsO1xuICAgICAgaWYgKHN0b3JtRngpIHtcbiAgICAgICAgc3Rvcm1GeC5zdHlsZS5vcGFjaXR5ID0gKHAuaW5TdG9ybUludGVuc2l0eSAqIDAuODUpLnRvRml4ZWQoMik7XG4gICAgICB9XG4gICAgICBjb25zdCB3ZWF0aGVyRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXdlYXRoZXJgKSBhcyBIVE1MRWxlbWVudCB8IG51bGw7XG4gICAgICBpZiAod2VhdGhlckVsKSB7XG4gICAgICAgIGlmIChwLmluU3Rvcm1JbnRlbnNpdHkgPiAwLjE2KSB7XG4gICAgICAgICAgY29uc3QgaXNUYWlsID0gcC5zdG9ybVdpbmRBbGlnbiA+IDAuMztcbiAgICAgICAgICBjb25zdCBpc0hlYWQgPSBwLnN0b3JtV2luZEFsaWduIDwgLTAuMztcbiAgICAgICAgICB3ZWF0aGVyRWwudGV4dENvbnRlbnQgPSBpc1RhaWxcbiAgICAgICAgICAgID8gYFNUT1JNOiAke3Auc3Rvcm1OYW1lfSBcdTIwMjIgVGFpbHdpbmQgK1NwZWVkYFxuICAgICAgICAgICAgOiBpc0hlYWRcbiAgICAgICAgICAgICAgPyBgU1RPUk06ICR7cC5zdG9ybU5hbWV9IFx1MjAyMiBIZWFkd2luZGBcbiAgICAgICAgICAgICAgOiBgU1RPUk06ICR7cC5zdG9ybU5hbWV9IFx1MjAyMiBDcm9zc3dpbmRgO1xuICAgICAgICAgIHdlYXRoZXJFbC5jbGFzc0xpc3QuYWRkKCd2aXNpYmxlJyk7XG4gICAgICAgICAgd2VhdGhlckVsLmNsYXNzTGlzdC50b2dnbGUoJ3RhaWx3aW5kJywgaXNUYWlsKTtcbiAgICAgICAgICB3ZWF0aGVyRWwuY2xhc3NMaXN0LnRvZ2dsZSgnaGVhZHdpbmQnLCBpc0hlYWQpO1xuICAgICAgICB9IGVsc2UgaWYgKHNpbS5zd2VsbEludGVuc2l0eSA+IDAuNDUpIHtcbiAgICAgICAgICB3ZWF0aGVyRWwudGV4dENvbnRlbnQgPSAnSGVhdnkgT2NlYW4gU3dlbGwnO1xuICAgICAgICAgIHdlYXRoZXJFbC5jbGFzc0xpc3QuYWRkKCd2aXNpYmxlJyk7XG4gICAgICAgICAgd2VhdGhlckVsLmNsYXNzTGlzdC5yZW1vdmUoJ3RhaWx3aW5kJywgJ2hlYWR3aW5kJyk7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgd2VhdGhlckVsLmNsYXNzTGlzdC5yZW1vdmUoJ3Zpc2libGUnLCAndGFpbHdpbmQnLCAnaGVhZHdpbmQnKTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBBcnRpZmFjdCBiYWRnZXMgKG9ubHkgcmUtcmVuZGVyIERPTSB3aGVuIGxpc3QgY2hhbmdlcylcbiAgICAgIGNvbnN0IGFydEtleSA9IHAuYXJ0aWZhY3RzLmpvaW4oJywnKTtcbiAgICAgIGlmIChhcnRLZXkgIT09IHRoaXMubGFzdEFydGlmYWN0S2V5c1tpXSkge1xuICAgICAgICB0aGlzLmxhc3RBcnRpZmFjdEtleXNbaV0gPSBhcnRLZXk7XG4gICAgICAgIGNvbnN0IGFydFJvdyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGAke3ByZWZpeH0tYXJ0aWZhY3RzYCk7XG4gICAgICAgIGlmIChhcnRSb3cpIHtcbiAgICAgICAgICBhcnRSb3cuY2xhc3NMaXN0LnRvZ2dsZSgnaGFzLWl0ZW1zJywgcC5hcnRpZmFjdHMubGVuZ3RoID4gMCk7XG4gICAgICAgICAgYXJ0Um93LmlubmVySFRNTCA9IHAuYXJ0aWZhY3RzXG4gICAgICAgICAgICAubWFwKChhaWQpID0+IHtcbiAgICAgICAgICAgICAgY29uc3QgZGVmID0gQVJUSUZBQ1RTW2FpZF07XG4gICAgICAgICAgICAgIHJldHVybiBgPHNwYW4gY2xhc3M9XCJhcnRpZmFjdC1iYWRnZVwiIHN0eWxlPVwiYm9yZGVyLWNvbG9yOiR7ZGVmLmNvbG9yfTtjb2xvcjoke2RlZi5jb2xvcn1cIiB0aXRsZT1cIiR7ZGVmLm5hbWV9OiAke2RlZi5kZXNjcmlwdGlvbn1cIj4ke0FSVElGQUNUX0lDT05TW2FpZF19PHNwYW4+JHtkZWYuc2hvcnROYW1lfTwvc3Bhbj48L3NwYW4+YDtcbiAgICAgICAgICAgIH0pXG4gICAgICAgICAgICAuam9pbignJyk7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1yZXBhaXItYnRuYCkhLmNsYXNzTGlzdC50b2dnbGUoJ2FjdGl2ZScsIHAucmVwYWlyaW5nKTtcblxuICAgICAgLy8gQWxlcnQgYmFubmVyXG4gICAgICBjb25zdCBhbGVydEVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1hbGVydGApITtcbiAgICAgIGlmIChwLmFsZXJ0KSB7XG4gICAgICAgIGFsZXJ0RWwudGV4dENvbnRlbnQgPSBwLmFsZXJ0LnRleHQ7XG4gICAgICAgIGFsZXJ0RWwuY2xhc3NMaXN0LmFkZCgndmlzaWJsZScpO1xuICAgICAgICBhbGVydEVsLmNsYXNzTGlzdC50b2dnbGUoJ2luZm8nLCBwLmFsZXJ0LmtpbmQgPT09ICdpbmZvJyk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBhbGVydEVsLmNsYXNzTGlzdC5yZW1vdmUoJ3Zpc2libGUnKTtcbiAgICAgIH1cblxuICAgICAgLy8gQWN0aXZlIFJhaWQgQm94XG4gICAgICBjb25zdCByYWlkQm94ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1yYWlkLWJveGApITtcbiAgICAgIGlmIChwLmFjdGl2ZVJhaWRJc2xhbmRJZCAhPT0gbnVsbCkge1xuICAgICAgICBjb25zdCBpc2wgPSBzaW0uaXNsYW5kc1twLmFjdGl2ZVJhaWRJc2xhbmRJZF07XG4gICAgICAgIGNvbnN0IGF0a1BvdyA9IE1hdGgucm91bmQoc2ltLmdldFBsYXllckNvbWJhdFBvd2VyKHApKTtcbiAgICAgICAgY29uc3QgZGVmUG93ID0gTWF0aC5yb3VuZChzaW0uZ2V0SXNsYW5kRGVmZW5zZVBvd2VyKGlzbCwgcC5pZCkpO1xuICAgICAgICByYWlkQm94LmNsYXNzTGlzdC5hZGQoJ3Zpc2libGUnKTtcbiAgICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1yYWlkLXRpdGxlYCkhLnRleHRDb250ZW50ID0gYFJhaWQ6ICR7aXNsLm5hbWV9YDtcbiAgICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1yYWlkLWF0a2ApIS50ZXh0Q29udGVudCA9IGBQb3dlciAke2F0a1Bvd30gKENyZXcgJHthY3RpdmVDcmV3fSlgO1xuICAgICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXJhaWQtZGVmYCkhLnRleHRDb250ZW50ID0gYERlZiAke2RlZlBvd30gKEdhcnIuICR7aXNsLmdhcnJpc29ufSlgO1xuICAgICAgICAoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoYCR7cHJlZml4fS1yYWlkLWJhcmApIGFzIEhUTUxFbGVtZW50KS5zdHlsZS53aWR0aCA9XG4gICAgICAgICAgYCR7TWF0aC5yb3VuZChpc2wucmFpZFByb2dyZXNzICogMTAwKX0lYDtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHJhaWRCb3guY2xhc3NMaXN0LnJlbW92ZSgndmlzaWJsZScpO1xuICAgICAgfVxuXG4gICAgICAvLyBDb250ZXh0IFByb21wdFxuICAgICAgY29uc3QgcHJvbXB0RWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChgJHtwcmVmaXh9LXByb21wdGApITtcbiAgICAgIGlmIChwLmNvbnRleHRQcm9tcHQpIHtcbiAgICAgICAgcHJvbXB0RWwudGV4dENvbnRlbnQgPSBwLmNvbnRleHRQcm9tcHQ7XG4gICAgICAgIHByb21wdEVsLmNsYXNzTGlzdC5hZGQoJ3Zpc2libGUnKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHByb21wdEVsLmNsYXNzTGlzdC5yZW1vdmUoJ3Zpc2libGUnKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICB0aGlzLmRyYXdNaW5pbWFwKHNpbSk7XG4gIH1cblxuICBwcml2YXRlIGRyYXdNaW5pbWFwKHNpbTogR2FtZVNpbXVsYXRpb24pOiB2b2lkIHtcbiAgICBjb25zdCBjdHggPSB0aGlzLm1pbmltYXBDdHg7XG4gICAgY29uc3QgdyA9IHRoaXMubWluaW1hcENhbnZhcy53aWR0aDtcbiAgICBjb25zdCBoID0gdGhpcy5taW5pbWFwQ2FudmFzLmhlaWdodDtcbiAgICBjdHguY2xlYXJSZWN0KDAsIDAsIHcsIGgpO1xuXG4gICAgLy8gT2NlYW4gYmFja2Ryb3BcbiAgICBjdHguZmlsbFN0eWxlID0gJyMwYzNiNWUnO1xuICAgIGN0eC5maWxsUmVjdCgwLCAwLCB3LCBoKTtcblxuICAgIGNvbnN0IHRvTWFwID0gKHY6IG51bWJlciwgc2l6ZTogbnVtYmVyKSA9PiAoKHYgKyBXT1JMRF9IQUxGX1NJWkUpIC8gKFdPUkxEX0hBTEZfU0laRSAqIDIpKSAqIChzaXplIC0gMTYpICsgODtcbiAgICBjb25zdCByYWRpdXNTY2FsZSA9ICh3IC0gMTYpIC8gKFdPUkxEX0hBTEZfU0laRSAqIDIpO1xuXG4gICAgLy8gRHluYW1pYyBTdG9ybSBab25lcyAoZHJhd24gYmVuZWF0aCBpc2xhbmRzL3NoaXBzIHNvIHRlcnJpdG9yeSBzdGF5cyBjbGVhcilcbiAgICBmb3IgKGNvbnN0IHMgb2Ygc2ltLnN0b3Jtcykge1xuICAgICAgY29uc3Qgc3ggPSB0b01hcChzLngsIHcpO1xuICAgICAgY29uc3Qgc3kgPSB0b01hcChzLnosIGgpO1xuICAgICAgY29uc3Qgc3IgPSBNYXRoLm1heCg3LCBzLnJhZGl1cyAqIHJhZGl1c1NjYWxlKTtcbiAgICAgIGN0eC5zYXZlKCk7XG4gICAgICBjdHgudHJhbnNsYXRlKHN4LCBzeSk7XG5cbiAgICAgIC8vIERhcmsgc3Rvcm0gY2xvdWQgZmlsbFxuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYygwLCAwLCBzciwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IHMubGlnaHRuaW5nRmxhc2ggPiAwLjIgPyAncmdiYSgxNzAsIDIyNCwgMjU1LCAwLjM0KScgOiAncmdiYSgxOCwgNDIsIDY4LCAwLjU2KSc7XG4gICAgICBjdHguZmlsbCgpO1xuXG4gICAgICAvLyBTd2lybGluZyBkYXNoZWQgcGVyaW1ldGVyIHJpbmdcbiAgICAgIGN0eC5zZXRMaW5lRGFzaChbNCwgM10pO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNDtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9IHMubGlnaHRuaW5nRmxhc2ggPiAwLjIgPyAnI2U2ZjhmZicgOiAncmdiYSgxMjYsIDIxNCwgMjU1LCAwLjg1KSc7XG4gICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICBjdHguYXJjKDAsIDAsIHNyLCBzaW0uZWxhcHNlZCAqIDAuOCwgc2ltLmVsYXBzZWQgKiAwLjggKyBNYXRoLlBJICogMik7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHguc2V0TGluZURhc2goW10pO1xuXG4gICAgICAvLyBXaW5kIGRpcmVjdGlvbiBhcnJvdyBpbnNpZGUgc3Rvcm1cbiAgICAgIGN0eC5yb3RhdGUocy53aW5kQW5nbGUpO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gJ3JnYmEoMTc1LCAyMzIsIDI1NSwgMC44NSknO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuMztcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8oLXNyICogMC40MiwgMCk7XG4gICAgICBjdHgubGluZVRvKHNyICogMC40MiwgMCk7XG4gICAgICBjdHgubGluZVRvKHNyICogMC4xNiwgLXNyICogMC4yMik7XG4gICAgICBjdHgubW92ZVRvKHNyICogMC40MiwgMCk7XG4gICAgICBjdHgubGluZVRvKHNyICogMC4xNiwgc3IgKiAwLjIyKTtcbiAgICAgIGN0eC5zdHJva2UoKTtcblxuICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICB9XG5cbiAgICAvLyBSZWd1bGFyIElzbGFuZHNcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiBzaW0uaXNsYW5kcykge1xuICAgICAgY29uc3QgbXggPSB0b01hcChpc2wueCwgdyk7XG4gICAgICBjb25zdCBteSA9IHRvTWFwKGlzbC56LCBoKTtcbiAgICAgIGNvbnN0IHIgPSBNYXRoLm1heCgzLjYsIChpc2wucmFkaXVzIC8gV09STERfSEFMRl9TSVpFKSAqIHcgKiAwLjU4KTtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5hcmMobXgsIG15LCByLCAwLCBNYXRoLlBJICogMik7XG4gICAgICBjdHguZmlsbFN0eWxlID0gZ2V0T3duZXJDb2xvckNzcyhpc2wub3duZXIpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5saW5lV2lkdGggPSBpc2wudW5kZXJSYWlkQnkgIT09IG51bGwgPyAyLjQgOiAxLjA7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSBpc2wudW5kZXJSYWlkQnkgIT09IG51bGwgPyAnI2ZmZmZmZicgOiAnIzEwMjQzOCc7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgfVxuXG4gICAgLy8gRGlzY292ZXJlZCBIaWRkZW4gVHJlYXN1cmUgSXNsYW5kcyAoZm9nLW9mLXdhcjogaGlkZGVuIHVudGlsIGRpc2NvdmVyZWQpXG4gICAgY29uc3QgcHVsc2UgPSAwLjU1ICsgMC40NSAqIE1hdGguc2luKHNpbS5lbGFwc2VkICogNC41KTtcbiAgICBmb3IgKGNvbnN0IHRpIG9mIHNpbS50cmVhc3VyZUlzbGFuZHMpIHtcbiAgICAgIGlmICghdGkuZGlzY292ZXJlZCkgY29udGludWU7XG4gICAgICBjb25zdCBteCA9IHRvTWFwKHRpLngsIHcpO1xuICAgICAgY29uc3QgbXkgPSB0b01hcCh0aS56LCBoKTtcbiAgICAgIGN0eC5zYXZlKCk7XG4gICAgICBjdHgudHJhbnNsYXRlKG14LCBteSk7XG4gICAgICBpZiAoIXRpLmxvb3RlZCkge1xuICAgICAgICBjdHguYmVnaW5QYXRoKCk7XG4gICAgICAgIGN0eC5hcmMoMCwgMCwgNS4yICsgcHVsc2UgKiAxLjgsIDAsIE1hdGguUEkgKiAyKTtcbiAgICAgICAgY3R4LmZpbGxTdHlsZSA9IGByZ2JhKDI1NSwgMjEzLCA3OSwgJHsoMC4yMiArIHB1bHNlICogMC4yMikudG9GaXhlZCgyKX0pYDtcbiAgICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIH1cbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8oMCwgLTQuOCk7XG4gICAgICBjdHgubGluZVRvKDQuMCwgMCk7XG4gICAgICBjdHgubGluZVRvKDAsIDQuOCk7XG4gICAgICBjdHgubGluZVRvKC00LjAsIDApO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IHRpLmxvb3RlZCA/ICcjNmU3NTdjJyA6ICcjZmZkNTRmJztcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHgubGluZVdpZHRoID0gMS4zO1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gdGkubG9vdGVkID8gJyMyYzM2NDAnIDogJyNmZmY4ZGMnO1xuICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgY3R4LnJlc3RvcmUoKTtcbiAgICB9XG5cbiAgICAvLyBTZWEgbW9uc3RlcnMgKG9yYW5nZSBLcmFrZW5zKVxuICAgIGZvciAoY29uc3QgbSBvZiBzaW0ubW9uc3RlcnMpIHtcbiAgICAgIGlmIChtLmhwIDw9IDApIGNvbnRpbnVlO1xuICAgICAgY29uc3QgbXggPSB0b01hcChtLngsIHcpO1xuICAgICAgY29uc3QgbXkgPSB0b01hcChtLnosIGgpO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4LmFyYyhteCwgbXksIDIuNCwgMCwgTWF0aC5QSSAqIDIpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjZTg3YTNkJztcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgfVxuXG4gICAgLy8gUGVhY2VmdWwgcm9hbWluZyBNZXJjaGFudCBTaGlwcyAoZ29sZC1ib3JkZXJlZCB0ZWFsIHNxdWFyZXMpXG4gICAgZm9yIChjb25zdCBtcyBvZiBzaW0ubWVyY2hhbnRzKSB7XG4gICAgICBjb25zdCBteCA9IHRvTWFwKG1zLngsIHcpO1xuICAgICAgY29uc3QgbXkgPSB0b01hcChtcy56LCBoKTtcbiAgICAgIGN0eC5zYXZlKCk7XG4gICAgICBjdHgudHJhbnNsYXRlKG14LCBteSk7XG4gICAgICBjdHguZmlsbFN0eWxlID0gJyNmZmQ1NGYnO1xuICAgICAgY3R4LmZpbGxSZWN0KC0yLjgsIC0yLjgsIDUuNiwgNS42KTtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAxLjI7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAnIzFhYmM5Yyc7XG4gICAgICBjdHguc3Ryb2tlUmVjdCgtMi44LCAtMi44LCA1LjYsIDUuNik7XG4gICAgICBjdHgucmVzdG9yZSgpO1xuICAgIH1cblxuICAgIC8vIEFJIFJpdmFsIENhcHRhaW4gU2hpcHMgKGNvbG9yZWQgZGlhbW9uZHMgd2l0aCBkYXJrIG91dGxpbmUpXG4gICAgZm9yIChjb25zdCBhaSBvZiBzaW0uYWlDYXB0YWlucykge1xuICAgICAgaWYgKGFpLnJlc3Bhd25UaW1lciA+IDApIGNvbnRpbnVlO1xuICAgICAgY29uc3QgbXggPSB0b01hcChhaS54LCB3KTtcbiAgICAgIGNvbnN0IG15ID0gdG9NYXAoYWkueiwgaCk7XG4gICAgICBjdHguc2F2ZSgpO1xuICAgICAgY3R4LnRyYW5zbGF0ZShteCwgbXkpO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbygwLCAtMy44KTtcbiAgICAgIGN0eC5saW5lVG8oMy40LCAwKTtcbiAgICAgIGN0eC5saW5lVG8oMCwgMy44KTtcbiAgICAgIGN0eC5saW5lVG8oLTMuNCwgMCk7XG4gICAgICBjdHguY2xvc2VQYXRoKCk7XG4gICAgICBjdHguZmlsbFN0eWxlID0gYWkuY29sb3JDc3M7XG4gICAgICBjdHguZmlsbCgpO1xuICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuMTtcbiAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjMDkxNTIzJztcbiAgICAgIGN0eC5zdHJva2UoKTtcbiAgICAgIGN0eC5yZXN0b3JlKCk7XG4gICAgfVxuXG4gICAgLy8gQ2FwdHVyZWQgRXNjb3J0IEZsZWV0IHNoaXBzIChzbWFsbGVyIHRlYW0tY29sb3JlZCB0cmlhbmdsZXMpXG4gICAgZm9yIChjb25zdCBlc2Mgb2Ygc2ltLmVzY29ydHMpIHtcbiAgICAgIGlmIChlc2MuaHAgPD0gMCkgY29udGludWU7XG4gICAgICBjb25zdCBteCA9IHRvTWFwKGVzYy54LCB3KTtcbiAgICAgIGNvbnN0IG15ID0gdG9NYXAoZXNjLnosIGgpO1xuICAgICAgY3R4LnNhdmUoKTtcbiAgICAgIGN0eC50cmFuc2xhdGUobXgsIG15KTtcbiAgICAgIGN0eC5yb3RhdGUoLWVzYy55YXcpO1xuICAgICAgY3R4LmJlZ2luUGF0aCgpO1xuICAgICAgY3R4Lm1vdmVUbygwLCAtMy40KTtcbiAgICAgIGN0eC5saW5lVG8oMi42LCAyLjgpO1xuICAgICAgY3R4LmxpbmVUbygtMi42LCAyLjgpO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9IGdldE93bmVyQ29sb3JDc3MoZXNjLm93bmVySWQpO1xuICAgICAgY3R4LmZpbGwoKTtcbiAgICAgIGN0eC5saW5lV2lkdGggPSAxLjA7XG4gICAgICBjdHguc3Ryb2tlU3R5bGUgPSAnI2ZmZjVkYyc7XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHgucmVzdG9yZSgpO1xuICAgIH1cblxuICAgIC8vIEFjdGl2ZSBQbGF5ZXIgc2hpcHMgJiBMb2NrLU9uIFRhcmdldCBSZXRpY2xlc1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc2ltLnBsYXllckNvdW50OyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSBzaW0ucGxheWVyc1tpIGFzIDAgfCAxXTtcbiAgICAgIGNvbnN0IGxvY2tlZCA9IHNpbS5nZXRMb2NrZWRUYXJnZXRJbmZvKHApO1xuICAgICAgaWYgKGxvY2tlZCkge1xuICAgICAgICBjb25zdCBseCA9IHRvTWFwKGxvY2tlZC54LCB3KTtcbiAgICAgICAgY29uc3QgbHkgPSB0b01hcChsb2NrZWQueiwgaCk7XG4gICAgICAgIGN0eC5zYXZlKCk7XG4gICAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgICAgY3R4LmFyYyhseCwgbHksIDYuMCArIHB1bHNlICogMS40LCAwLCBNYXRoLlBJICogMik7XG4gICAgICAgIGN0eC5zdHJva2VTdHlsZSA9ICcjZmY1ZTU3JztcbiAgICAgICAgY3R4LmxpbmVXaWR0aCA9IDEuNjtcbiAgICAgICAgY3R4LnN0cm9rZSgpO1xuICAgICAgICBjdHgucmVzdG9yZSgpO1xuICAgICAgfVxuICAgICAgY29uc3QgbXggPSB0b01hcChwLngsIHcpO1xuICAgICAgY29uc3QgbXkgPSB0b01hcChwLnosIGgpO1xuICAgICAgY3R4LnNhdmUoKTtcbiAgICAgIGN0eC50cmFuc2xhdGUobXgsIG15KTtcbiAgICAgIGN0eC5yb3RhdGUoLXAueWF3KTtcbiAgICAgIGN0eC5iZWdpblBhdGgoKTtcbiAgICAgIGN0eC5tb3ZlVG8oMCwgLTUuNSk7XG4gICAgICBjdHgubGluZVRvKDQsIDQuNSk7XG4gICAgICBjdHgubGluZVRvKC00LCA0LjUpO1xuICAgICAgY3R4LmNsb3NlUGF0aCgpO1xuICAgICAgY3R4LmZpbGxTdHlsZSA9ICcjZmZmZmZmJztcbiAgICAgIGN0eC5maWxsKCk7XG4gICAgICBjdHgubGluZVdpZHRoID0gMS42O1xuICAgICAgY3R4LnN0cm9rZVN0eWxlID0gVEVBTV9IRVhbaSBhcyAwIHwgMV07XG4gICAgICBjdHguc3Ryb2tlKCk7XG4gICAgICBjdHgucmVzdG9yZSgpO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgcmVuZGVyR2FtZU92ZXIoc2ltOiBHYW1lU2ltdWxhdGlvbik6IHZvaWQge1xuICAgIGNvbnN0IHRpdGxlID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ3dpbm5lci10aXRsZScpITtcbiAgICBjb25zdCByZWFzb24gPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnd2lubmVyLXJlYXNvbicpITtcbiAgICBjb25zdCBzdGF0cyA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCd3aW5uZXItc3RhdHMnKSE7XG5cbiAgICBpZiAoc2ltLndpbm5lcklkID09PSAtMSkge1xuICAgICAgdGl0bGUudGV4dENvbnRlbnQgPSAnRHJhdyEnO1xuICAgIH0gZWxzZSBpZiAoc2ltLndpbm5lcklkID09PSAwIHx8IHNpbS53aW5uZXJJZCA9PT0gMSkge1xuICAgICAgdGl0bGUudGV4dENvbnRlbnQgPSBgJHtzaW0ucGxheWVyc1tzaW0ud2lubmVySWRdLm5hbWV9IFdpbnMhYDtcbiAgICB9IGVsc2Uge1xuICAgICAgY29uc3QgYWkgPSBzaW0uYWlDYXB0YWluc1tzaW0ud2lubmVySWQgLSAyXTtcbiAgICAgIHRpdGxlLnRleHRDb250ZW50ID0gYCR7YWkgPyBhaS5uYW1lIDogJ0FJIFJpdmFsJ30gV2lucyFgO1xuICAgIH1cbiAgICByZWFzb24udGV4dENvbnRlbnQgPSBzaW0ud2luUmVhc29uO1xuXG4gICAgaWYgKHNpbS5wbGF5ZXJDb3VudCA9PT0gMSkge1xuICAgICAgY29uc3QgcDAgPSBzaW0ucGxheWVyc1swXTtcbiAgICAgIGxldCB0b3BBaSA9IHNpbS5haUNhcHRhaW5zWzBdIHx8IG51bGw7XG4gICAgICBsZXQgdG9wQWlTY29yZSA9IHRvcEFpID8gc2ltLmdldEFJSW1wZXJpYWxTY29yZSh0b3BBaSkgOiAtMTtcbiAgICAgIGZvciAoY29uc3QgYWkgb2Ygc2ltLmFpQ2FwdGFpbnMpIHtcbiAgICAgICAgY29uc3Qgc2MgPSBzaW0uZ2V0QUlJbXBlcmlhbFNjb3JlKGFpKTtcbiAgICAgICAgaWYgKHNjID4gdG9wQWlTY29yZSkge1xuICAgICAgICAgIHRvcEFpU2NvcmUgPSBzYztcbiAgICAgICAgICB0b3BBaSA9IGFpO1xuICAgICAgICB9XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHAwQ2FyZCA9IGBcbiAgICAgICAgPGRpdiBjbGFzcz1cImhlbHAtYm94XCI+XG4gICAgICAgICAgPGgzIHN0eWxlPVwiY29sb3I6JHtURUFNX0hFWFswXX1cIj4ke3AwLm5hbWV9PC9oMz5cbiAgICAgICAgICBJc2xhbmRzOiA8Yj4ke3NpbS5nZXRPd25lZElzbGFuZENvdW50KDApfTwvYj48YnIvPlxuICAgICAgICAgIFNoaXAgQ3JldzogPGI+JHtwMC5jcmV3fTwvYj48YnIvPlxuICAgICAgICAgIEdvbGQ6IDxiPiR7TWF0aC5mbG9vcihwMC5nb2xkKX08L2I+IFx1MjAyMiBUcmFkZXM6IDxiPiR7cDAudHJhZGVzQ29tcGxldGVkfTwvYj48YnIvPlxuICAgICAgICAgIEFydGlmYWN0cyBIZWxkOiA8Yj4ke3AwLmFydGlmYWN0cy5sZW5ndGh9PC9iPjxici8+XG4gICAgICAgICAgUHJpc29uZXJzIENhcHR1cmVkOiA8Yj4ke3AwLnByaXNvbmVyc0NhcHR1cmVkfTwvYj48YnIvPlxuICAgICAgICAgIEVtcGlyZSBTY29yZTogPGI+JHtzaW0uZ2V0SW1wZXJpYWxTY29yZSgwKX08L2I+XG4gICAgICAgIDwvZGl2PlxuICAgICAgYDtcbiAgICAgIGNvbnN0IGFpQ2FyZCA9IHRvcEFpXG4gICAgICAgID8gYFxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJoZWxwLWJveFwiPlxuICAgICAgICAgICAgPGgzIHN0eWxlPVwiY29sb3I6JHt0b3BBaS5jb2xvckNzc31cIj4ke3RvcEFpLm5hbWV9IChUb3AgQUkpPC9oMz5cbiAgICAgICAgICAgIElzbGFuZHM6IDxiPiR7c2ltLmdldE93bmVkSXNsYW5kQ291bnQodG9wQWkub3duZXJJZCl9PC9iPjxici8+XG4gICAgICAgICAgICBTaGlwIENyZXc6IDxiPiR7dG9wQWkuY3Jld308L2I+PGJyLz5cbiAgICAgICAgICAgIEdvbGQ6IDxiPiR7TWF0aC5mbG9vcih0b3BBaS5nb2xkKX08L2I+PGJyLz5cbiAgICAgICAgICAgIFN1cHBsaWVzOiA8Yj4ke01hdGguZmxvb3IodG9wQWkuc3VwcGxpZXMpfTwvYj48YnIvPlxuICAgICAgICAgICAgU3RyZW5ndGggVGllcjogPGI+JHt0b3BBaS50aWVyLmNoYXJBdCgwKS50b1VwcGVyQ2FzZSgpICsgdG9wQWkudGllci5zbGljZSgxKX08L2I+PGJyLz5cbiAgICAgICAgICAgIEVtcGlyZSBTY29yZTogPGI+JHt0b3BBaVNjb3JlfTwvYj5cbiAgICAgICAgICA8L2Rpdj5cbiAgICAgICAgYFxuICAgICAgICA6ICcnO1xuICAgICAgc3RhdHMuaW5uZXJIVE1MID0gcDBDYXJkICsgYWlDYXJkO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIHN0YXRzLmlubmVySFRNTCA9IHNpbS5wbGF5ZXJzXG4gICAgICAubWFwKChwLCBpZHgpID0+IHtcbiAgICAgICAgY29uc3Qgb2lkID0gaWR4IGFzIDAgfCAxO1xuICAgICAgICByZXR1cm4gYFxuICAgICAgICAgIDxkaXYgY2xhc3M9XCJoZWxwLWJveFwiPlxuICAgICAgICAgICAgPGgzIHN0eWxlPVwiY29sb3I6JHtURUFNX0hFWFtvaWRdfVwiPiR7cC5uYW1lfTwvaDM+XG4gICAgICAgICAgICBJc2xhbmRzOiA8Yj4ke3NpbS5nZXRPd25lZElzbGFuZENvdW50KG9pZCl9PC9iPjxici8+XG4gICAgICAgICAgICBTaGlwIENyZXc6IDxiPiR7cC5jcmV3fTwvYj48YnIvPlxuICAgICAgICAgICAgR29sZDogPGI+JHtNYXRoLmZsb29yKHAuZ29sZCl9PC9iPiBcdTIwMjIgVHJhZGVzOiA8Yj4ke3AudHJhZGVzQ29tcGxldGVkfTwvYj48YnIvPlxuICAgICAgICAgICAgQXJ0aWZhY3RzIEhlbGQ6IDxiPiR7cC5hcnRpZmFjdHMubGVuZ3RofTwvYj48YnIvPlxuICAgICAgICAgICAgUHJpc29uZXJzIENhcHR1cmVkOiA8Yj4ke3AucHJpc29uZXJzQ2FwdHVyZWR9PC9iPjxici8+XG4gICAgICAgICAgICBFbXBpcmUgU2NvcmU6IDxiPiR7c2ltLmdldEltcGVyaWFsU2NvcmUob2lkKX08L2I+XG4gICAgICAgICAgPC9kaXY+XG4gICAgICAgIGA7XG4gICAgICB9KVxuICAgICAgLmpvaW4oJycpO1xuICB9XG59XG4iLCAiaW1wb3J0IHR5cGUgeyBBSURpZmZpY3VsdHksIEFydGlmYWN0RGVmLCBBcnRpZmFjdElkLCBJc2xhbmRCaW9tZSwgTWVyY2hhbnRPZmZlclR5cGUgfSBmcm9tICcuL3R5cGVzJztcblxuZXhwb3J0IGNvbnN0IFdPUkxEX0hBTEZfU0laRSA9IDM0MDtcbmV4cG9ydCBjb25zdCBNQVRDSF9EVVJBVElPTl9TRUMgPSA0ODA7IC8vIDggbWludXRlc1xuZXhwb3J0IGNvbnN0IElTTEFORFNfVE9fV0lOID0gMTU7XG5leHBvcnQgY29uc3QgU1RBUlRJTkdfR09MRCA9IDYwO1xuZXhwb3J0IGNvbnN0IE1BWF9BSV9DQVBUQUlOUyA9IDEwO1xuZXhwb3J0IGNvbnN0IE1BWF9TVE9STVMgPSA2O1xuXG5leHBvcnQgY29uc3QgUExBWUVSX1NUQVJUX1g6IFtudW1iZXIsIG51bWJlcl0gPSBbLTI0MCwgMjQwXTtcbmV4cG9ydCBjb25zdCBQTEFZRVJfU1RBUlRfWjogW251bWJlciwgbnVtYmVyXSA9IFstOCwgLThdO1xuXG5leHBvcnQgY29uc3QgVEVBTV9DT0xPUlM6IFJlY29yZDxudW1iZXIsIG51bWJlcj4gPSB7XG4gIFstMV06IDB4ZTJiNzVjLCAvLyBOZXV0cmFsIGdvbGRcbiAgMDogMHhlODRjM2QsICAgIC8vIFAxIENyaW1zb25cbiAgMTogMHgzNDk4ZGIsICAgIC8vIFAyIFNhcHBoaXJlXG59O1xuXG5leHBvcnQgY29uc3QgVEVBTV9IRVg6IFJlY29yZDxudW1iZXIsIHN0cmluZz4gPSB7XG4gIFstMV06ICcjZTJiNzVjJyxcbiAgMDogJyNlODRjM2QnLFxuICAxOiAnIzM0OThkYicsXG59O1xuXG5leHBvcnQgY29uc3QgQUlfUEFMRVRURTogQXJyYXk8eyBoZXg6IG51bWJlcjsgY3NzOiBzdHJpbmcgfT4gPSBbXG4gIHsgaGV4OiAweDJlY2M3MSwgY3NzOiAnIzJlY2M3MScgfSwgLy8gRW1lcmFsZFxuICB7IGhleDogMHg5YjU5YjYsIGNzczogJyM5YjU5YjYnIH0sIC8vIEFtZXRoeXN0XG4gIHsgaGV4OiAweGYzOWMxMiwgY3NzOiAnI2YzOWMxMicgfSwgLy8gVGFuZ2VyaW5lXG4gIHsgaGV4OiAweDFhYmM5YywgY3NzOiAnIzFhYmM5YycgfSwgLy8gVGVhbFxuICB7IGhleDogMHhlODQzOTMsIGNzczogJyNlODQzOTMnIH0sIC8vIE1hZ2VudGFcbiAgeyBoZXg6IDB4YTNjYjM4LCBjc3M6ICcjYTNjYjM4JyB9LCAvLyBMaW1lXG4gIHsgaGV4OiAweGZmNzk3OSwgY3NzOiAnI2ZmNzk3OScgfSwgLy8gQ29yYWxcbiAgeyBoZXg6IDB4NmM1Y2U3LCBjc3M6ICcjNmM1Y2U3JyB9LCAvLyBJbmRpZ29cbiAgeyBoZXg6IDB4ZTY3ZTIyLCBjc3M6ICcjZTY3ZTIyJyB9LCAvLyBDb3BwZXJcbiAgeyBoZXg6IDB4MDBkMmQzLCBjc3M6ICcjMDBkMmQzJyB9LCAvLyBDeWFuXG5dO1xuXG5leHBvcnQgZnVuY3Rpb24gZ2V0T3duZXJDb2xvckhleChvd25lcjogbnVtYmVyKTogbnVtYmVyIHtcbiAgaWYgKG93bmVyIGluIFRFQU1fQ09MT1JTKSByZXR1cm4gVEVBTV9DT0xPUlNbb3duZXJdO1xuICBjb25zdCBhaUlkeCA9IG93bmVyIC0gMjtcbiAgaWYgKGFpSWR4ID49IDAgJiYgYWlJZHggPCBBSV9QQUxFVFRFLmxlbmd0aCkgcmV0dXJuIEFJX1BBTEVUVEVbYWlJZHhdLmhleDtcbiAgcmV0dXJuIFRFQU1fQ09MT1JTWy0xXTtcbn1cblxuZXhwb3J0IGZ1bmN0aW9uIGdldE93bmVyQ29sb3JDc3Mob3duZXI6IG51bWJlcik6IHN0cmluZyB7XG4gIGlmIChvd25lciBpbiBURUFNX0hFWCkgcmV0dXJuIFRFQU1fSEVYW293bmVyXTtcbiAgY29uc3QgYWlJZHggPSBvd25lciAtIDI7XG4gIGlmIChhaUlkeCA+PSAwICYmIGFpSWR4IDwgQUlfUEFMRVRURS5sZW5ndGgpIHJldHVybiBBSV9QQUxFVFRFW2FpSWR4XS5jc3M7XG4gIHJldHVybiBURUFNX0hFWFstMV07XG59XG5cbmV4cG9ydCBjb25zdCBBSV9DQVBUQUlOX05BTUVTOiBzdHJpbmdbXSA9IFtcbiAgJ0NhcHQuIEJsYWNrdGlkZScsXG4gICdDYXB0LiBBdXJlbGlhJyxcbiAgJ0NhcHQuIElyb253YWtlJyxcbiAgJ0NhcHQuIENvcnZ1cycsXG4gICdDYXB0LiBSZWRmaW4nLFxuICAnQ2FwdC4gVmVzcGVyJyxcbiAgJ0NhcHQuIEJyaW5lY2xhdycsXG4gICdDYXB0LiBLZXN0cmVsJyxcbiAgJ0NhcHQuIFNvbGlzJyxcbiAgJ0NhcHQuIEdhbGVib3JuJyxcbiAgJ0NhcHQuIFJvb2snLFxuICAnQ2FwdC4gRHJpZnR3b29kJyxcbiAgJ0NhcHQuIEZsaW50bG9jaycsXG4gICdDYXB0LiBNYXJpcycsXG4gICdDYXB0LiBTdG9ybWhlbG0nLFxuICAnQ2FwdC4gT2FraGFydCcsXG4gICdDYXB0LiBTa2VycnknLFxuICAnQ2FwdC4gSGFsY3lvbicsXG4gICdDYXB0LiBSZWVmd2Fsa2VyJyxcbiAgJ0NhcHQuIFNhYmxlJyxcbl07XG5cbmV4cG9ydCBjb25zdCBBSV9TUEFXTl9QT0lOVFM6IEFycmF5PHsgeDogbnVtYmVyOyB6OiBudW1iZXIgfT4gPSBbXG4gIHsgeDogLTEzNSwgejogLTIyNSB9LFxuICB7IHg6IDEzNSwgejogMjI1IH0sXG4gIHsgeDogMTM1LCB6OiAtMjI1IH0sXG4gIHsgeDogLTEzNSwgejogMjI1IH0sXG4gIHsgeDogMCwgejogLTcyIH0sXG4gIHsgeDogMCwgejogNzIgfSxcbiAgeyB4OiAtMjU1LCB6OiAtMTU1IH0sXG4gIHsgeDogMjU1LCB6OiAxNTUgfSxcbiAgeyB4OiAyNTUsIHo6IC0xNTUgfSxcbiAgeyB4OiAtMjU1LCB6OiAxNTUgfSxcbl07XG5cbmV4cG9ydCBpbnRlcmZhY2UgRGlmZmljdWx0eUNvbmZpZyB7XG4gIGxhYmVsOiBzdHJpbmc7XG4gIHN0b3JtQ291bnQ6IG51bWJlcjtcbiAgbW9uc3RlckNvdW50OiBudW1iZXI7XG4gIGVuZXJneURyYWluTXVsdDogbnVtYmVyO1xuICBzYXREcmFpbk11bHQ6IG51bWJlcjtcbiAgYnJhd2xUaHJlc2hvbGQ6IG51bWJlcjtcbiAgc3Rvcm1TdHJlbmd0aE11bHQ6IG51bWJlcjtcbiAgdGllcldlaWdodHM6IFtudW1iZXIsIG51bWJlciwgbnVtYmVyXTsgLy8gW3dlYWssIGF2ZXJhZ2UsIHN0cm9uZ11cbn1cblxuZXhwb3J0IGNvbnN0IERJRkZJQ1VMVFlfU0VUVElOR1M6IFJlY29yZDxBSURpZmZpY3VsdHksIERpZmZpY3VsdHlDb25maWc+ID0ge1xuICBlYXN5OiB7XG4gICAgbGFiZWw6ICdFYXN5JyxcbiAgICBzdG9ybUNvdW50OiAzLFxuICAgIG1vbnN0ZXJDb3VudDogOCxcbiAgICBlbmVyZ3lEcmFpbk11bHQ6IDAuOCxcbiAgICBzYXREcmFpbk11bHQ6IDAuOCxcbiAgICBicmF3bFRocmVzaG9sZDogMjAsXG4gICAgc3Rvcm1TdHJlbmd0aE11bHQ6IDAuODUsXG4gICAgdGllcldlaWdodHM6IFswLjYsIDAuMywgMC4xXSxcbiAgfSxcbiAgbW9kZXJhdGU6IHtcbiAgICBsYWJlbDogJ01vZGVyYXRlJyxcbiAgICBzdG9ybUNvdW50OiA0LFxuICAgIG1vbnN0ZXJDb3VudDogMTEsXG4gICAgZW5lcmd5RHJhaW5NdWx0OiAxLjAsXG4gICAgc2F0RHJhaW5NdWx0OiAxLjAsXG4gICAgYnJhd2xUaHJlc2hvbGQ6IDI1LFxuICAgIHN0b3JtU3RyZW5ndGhNdWx0OiAxLjAsXG4gICAgdGllcldlaWdodHM6IFswLjI1LCAwLjUsIDAuMjVdLFxuICB9LFxuICBjb21wZXRpdGl2ZToge1xuICAgIGxhYmVsOiAnQ29tcGV0aXRpdmUnLFxuICAgIHN0b3JtQ291bnQ6IDYsXG4gICAgbW9uc3RlckNvdW50OiAxNSxcbiAgICBlbmVyZ3lEcmFpbk11bHQ6IDEuMzUsXG4gICAgc2F0RHJhaW5NdWx0OiAxLjM4LFxuICAgIGJyYXdsVGhyZXNob2xkOiAzMixcbiAgICBzdG9ybVN0cmVuZ3RoTXVsdDogMS4yNSxcbiAgICB0aWVyV2VpZ2h0czogWzAuMSwgMC4yNSwgMC42NV0sXG4gIH0sXG59O1xuXG5leHBvcnQgaW50ZXJmYWNlIElzbGFuZERlZiB7XG4gIGlkOiBudW1iZXI7XG4gIG5hbWU6IHN0cmluZztcbiAgeDogbnVtYmVyO1xuICB6OiBudW1iZXI7XG4gIHJhZGl1czogbnVtYmVyO1xuICBkb2NrQW5nbGU6IG51bWJlcjtcbiAgaW5pdGlhbEdhcnJpc29uOiBudW1iZXI7XG4gIGJpb21lOiBJc2xhbmRCaW9tZTtcbiAgZm9vZFJhdGU6IG51bWJlcjtcbiAgZHJpbmtSYXRlOiBudW1iZXI7XG4gIHN1cHBseVJhdGU6IG51bWJlcjtcbn1cblxuZXhwb3J0IGNvbnN0IElTTEFORF9ERUZTOiBJc2xhbmREZWZbXSA9IFtcbiAgLy8gQ2VudHJhbCBjb250ZXN0ZWQgYXJjaGlwZWxhZ28gKDUpXG4gIHsgaWQ6IDAsIG5hbWU6ICdDcm93biBDaXRhZGVsJywgeDogMCwgejogMCwgcmFkaXVzOiAxNy41LCBkb2NrQW5nbGU6IDAuNCwgaW5pdGlhbEdhcnJpc29uOiA1LCBiaW9tZTogJ3ZvbGNhbmljJywgZm9vZFJhdGU6IDEuMiwgZHJpbmtSYXRlOiAxLjEsIHN1cHBseVJhdGU6IDEuNSB9LFxuICB7IGlkOiAxLCBuYW1lOiAnTm9ydGh3YXRjaCBCYXN0aW9uJywgeDogMCwgejogLTEyMiwgcmFkaXVzOiAxNS4wLCBkb2NrQW5nbGU6IE1hdGguUEkgKiAwLjUsIGluaXRpYWxHYXJyaXNvbjogNCwgYmlvbWU6ICdlbWVyYWxkJywgZm9vZFJhdGU6IDEuMSwgZHJpbmtSYXRlOiAxLjIsIHN1cHBseVJhdGU6IDEuMSB9LFxuICB7IGlkOiAyLCBuYW1lOiAnU291dGh3aW5kIEhhcmJvcicsIHg6IDAsIHo6IDEyMiwgcmFkaXVzOiAxNS4wLCBkb2NrQW5nbGU6IC1NYXRoLlBJICogMC41LCBpbml0aWFsR2Fycmlzb246IDMsIGJpb21lOiAnY29yYWwnLCBmb29kUmF0ZTogMS4zLCBkcmlua1JhdGU6IDEuMCwgc3VwcGx5UmF0ZTogMS4wIH0sXG4gIHsgaWQ6IDMsIG5hbWU6ICdTdW5rZW4gU3BpcmUnLCB4OiAtOCwgejogLTI1MiwgcmFkaXVzOiAxMy41LCBkb2NrQW5nbGU6IDEuNSwgaW5pdGlhbEdhcnJpc29uOiAzLCBiaW9tZTogJ3ZvbGNhbmljJywgZm9vZFJhdGU6IDAuOSwgZHJpbmtSYXRlOiAxLjAsIHN1cHBseVJhdGU6IDEuNSB9LFxuICB7IGlkOiA0LCBuYW1lOiAnRnJvc3RwZWFrIFJlYWNoJywgeDogOCwgejogMjUyLCByYWRpdXM6IDE0LjAsIGRvY2tBbmdsZTogLTEuNSwgaW5pdGlhbEdhcnJpc29uOiAzLCBiaW9tZTogJ21pc3R5JywgZm9vZFJhdGU6IDEuMCwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMyB9LFxuXG4gIC8vIFdlc3Qgc2VjdG9yIFx1MjAxNCBQbGF5ZXIgMSBzaWRlICgxMilcbiAgeyBpZDogNSwgbmFtZTogJ1doaXNwZXJpbmcgUmVlZicsIHg6IC04NSwgejogLTU1LCByYWRpdXM6IDEzLjAsIGRvY2tBbmdsZTogMC4yNSwgaW5pdGlhbEdhcnJpc29uOiAyLCBiaW9tZTogJ2NvcmFsJywgZm9vZFJhdGU6IDEuMCwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMSB9LFxuICB7IGlkOiA2LCBuYW1lOiAnRHJpZnR3b29kIENheScsIHg6IC04OCwgejogNjIsIHJhZGl1czogMTMuMCwgZG9ja0FuZ2xlOiAtMC4zLCBpbml0aWFsR2Fycmlzb246IDIsIGJpb21lOiAndHJvcGljYWwnLCBmb29kUmF0ZTogMS4zLCBkcmlua1JhdGU6IDEuMSwgc3VwcGx5UmF0ZTogMS4wIH0sXG4gIHsgaWQ6IDcsIG5hbWU6ICdBbWJlciBDb3ZlJywgeDogLTEwNSwgejogLTE3NSwgcmFkaXVzOiAxMy41LCBkb2NrQW5nbGU6IDEuMDUsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICdnb2xkZW4nLCBmb29kUmF0ZTogMS4wLCBkcmlua1JhdGU6IDEuNCwgc3VwcGx5UmF0ZTogMS4wIH0sXG4gIHsgaWQ6IDgsIG5hbWU6ICdFbWVyYWxkIFNob2FsJywgeDogLTEwNSwgejogMTc1LCByYWRpdXM6IDEzLjUsIGRvY2tBbmdsZTogLTEuMDUsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICdlbWVyYWxkJywgZm9vZFJhdGU6IDEuMiwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMCB9LFxuICB7IGlkOiA5LCBuYW1lOiAnUGVhcmwgQ2F5JywgeDogLTE4MCwgejogLTY4LCByYWRpdXM6IDE0LjAsIGRvY2tBbmdsZTogMi4zNSwgaW5pdGlhbEdhcnJpc29uOiAwLCBiaW9tZTogJ3Ryb3BpY2FsJywgZm9vZFJhdGU6IDEuMywgZHJpbmtSYXRlOiAxLjAsIHN1cHBseVJhdGU6IDAuOSB9LFxuICB7IGlkOiAxMCwgbmFtZTogJ1BhbG0gSGF2ZW4nLCB4OiAtMTgyLCB6OiA2OCwgcmFkaXVzOiAxNC4wLCBkb2NrQW5nbGU6IC0yLjM1LCBpbml0aWFsR2Fycmlzb246IDAsIGJpb21lOiAndHJvcGljYWwnLCBmb29kUmF0ZTogMS40LCBkcmlua1JhdGU6IDEuMSwgc3VwcGx5UmF0ZTogMC45IH0sXG4gIHsgaWQ6IDExLCBuYW1lOiAnU3Rvcm1jcmFnJywgeDogLTIwNSwgejogLTE4NSwgcmFkaXVzOiAxNS4wLCBkb2NrQW5nbGU6IDAuNzUsIGluaXRpYWxHYXJyaXNvbjogMiwgYmlvbWU6ICd2b2xjYW5pYycsIGZvb2RSYXRlOiAwLjksIGRyaW5rUmF0ZTogMS4wLCBzdXBwbHlSYXRlOiAxLjUgfSxcbiAgeyBpZDogMTIsIG5hbWU6ICdNaXN0d29vZCBGam9yZCcsIHg6IC0yMDUsIHo6IDE4NSwgcmFkaXVzOiAxNC41LCBkb2NrQW5nbGU6IC0wLjc1LCBpbml0aWFsR2Fycmlzb246IDIsIGJpb21lOiAnbWlzdHknLCBmb29kUmF0ZTogMS4xLCBkcmlua1JhdGU6IDEuMywgc3VwcGx5UmF0ZTogMS4yIH0sXG4gIHsgaWQ6IDEzLCBuYW1lOiAnTm9ydGh2ZWlsIElzbGUnLCB4OiAtMTQ1LCB6OiAtMjg1LCByYWRpdXM6IDEzLjAsIGRvY2tBbmdsZTogMS4zLCBpbml0aWFsR2Fycmlzb246IDAsIGJpb21lOiAnbWlzdHknLCBmb29kUmF0ZTogMS4wLCBkcmlua1JhdGU6IDEuMywgc3VwcGx5UmF0ZTogMS4yIH0sXG4gIHsgaWQ6IDE0LCBuYW1lOiAnU3VubGl0IEF0b2xsJywgeDogLTE0NSwgejogMjg1LCByYWRpdXM6IDEzLjAsIGRvY2tBbmdsZTogLTEuMywgaW5pdGlhbEdhcnJpc29uOiAwLCBiaW9tZTogJ2dvbGRlbicsIGZvb2RSYXRlOiAxLjMsIGRyaW5rUmF0ZTogMS4yLCBzdXBwbHlSYXRlOiAxLjAgfSxcbiAgeyBpZDogMTUsIG5hbWU6ICdJcm9uYmF5IENsaWZmJywgeDogLTI5MiwgejogLTEyNSwgcmFkaXVzOiAxMy41LCBkb2NrQW5nbGU6IDAuNDUsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICd2b2xjYW5pYycsIGZvb2RSYXRlOiAwLjksIGRyaW5rUmF0ZTogMS4wLCBzdXBwbHlSYXRlOiAxLjQgfSxcbiAgeyBpZDogMTYsIG5hbWU6ICdDb3JhbCBTYW5jdHVhcnknLCB4OiAtMjkyLCB6OiAxMjUsIHJhZGl1czogMTMuNSwgZG9ja0FuZ2xlOiAtMC40NSwgaW5pdGlhbEdhcnJpc29uOiAwLCBiaW9tZTogJ2NvcmFsJywgZm9vZFJhdGU6IDEuMiwgZHJpbmtSYXRlOiAxLjIsIHN1cHBseVJhdGU6IDEuMSB9LFxuXG4gIC8vIEVhc3Qgc2VjdG9yIFx1MjAxNCBQbGF5ZXIgMiBzaWRlICgxMilcbiAgeyBpZDogMTcsIG5hbWU6ICdTYXBwaGlyZSBPdXRwb3N0JywgeDogODUsIHo6IDU1LCByYWRpdXM6IDEzLjAsIGRvY2tBbmdsZTogTWF0aC5QSSArIDAuMjUsIGluaXRpYWxHYXJyaXNvbjogMiwgYmlvbWU6ICdlbWVyYWxkJywgZm9vZFJhdGU6IDEuMCwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMSB9LFxuICB7IGlkOiAxOCwgbmFtZTogJ0F6dXJlIFNob2FsJywgeDogODgsIHo6IC02MiwgcmFkaXVzOiAxMy4wLCBkb2NrQW5nbGU6IE1hdGguUEkgLSAwLjMsIGluaXRpYWxHYXJyaXNvbjogMiwgYmlvbWU6ICdjb3JhbCcsIGZvb2RSYXRlOiAxLjMsIGRyaW5rUmF0ZTogMS4xLCBzdXBwbHlSYXRlOiAxLjAgfSxcbiAgeyBpZDogMTksIG5hbWU6ICdTdW5maXJlIElzbGUnLCB4OiAxMDUsIHo6IC0xNzUsIHJhZGl1czogMTMuNSwgZG9ja0FuZ2xlOiBNYXRoLlBJIC0gMS4wNSwgaW5pdGlhbEdhcnJpc29uOiAwLCBiaW9tZTogJ3Ryb3BpY2FsJywgZm9vZFJhdGU6IDEuMCwgZHJpbmtSYXRlOiAxLjQsIHN1cHBseVJhdGU6IDEuMCB9LFxuICB7IGlkOiAyMCwgbmFtZTogJ0phZGUgTGFnb29uJywgeDogMTA1LCB6OiAxNzUsIHJhZGl1czogMTMuNSwgZG9ja0FuZ2xlOiAtTWF0aC5QSSArIDEuMDUsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICdlbWVyYWxkJywgZm9vZFJhdGU6IDEuMiwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMCB9LFxuICB7IGlkOiAyMSwgbmFtZTogJ0dvbGRlbiBCYXknLCB4OiAxODAsIHo6IC02OCwgcmFkaXVzOiAxNC4wLCBkb2NrQW5nbGU6IDAuNzgsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICdnb2xkZW4nLCBmb29kUmF0ZTogMS4zLCBkcmlua1JhdGU6IDEuMCwgc3VwcGx5UmF0ZTogMC45IH0sXG4gIHsgaWQ6IDIyLCBuYW1lOiAnQ29jb251dCBSZWFjaCcsIHg6IDE4MiwgejogNjgsIHJhZGl1czogMTQuMCwgZG9ja0FuZ2xlOiAtMC43OCwgaW5pdGlhbEdhcnJpc29uOiAwLCBiaW9tZTogJ3Ryb3BpY2FsJywgZm9vZFJhdGU6IDEuNCwgZHJpbmtSYXRlOiAxLjEsIHN1cHBseVJhdGU6IDAuOSB9LFxuICB7IGlkOiAyMywgbmFtZTogJ0lyb25jbGlmZiBLZWVwJywgeDogMjA1LCB6OiAtMTg1LCByYWRpdXM6IDE1LjAsIGRvY2tBbmdsZTogTWF0aC5QSSAtIDAuNzUsIGluaXRpYWxHYXJyaXNvbjogMiwgYmlvbWU6ICd2b2xjYW5pYycsIGZvb2RSYXRlOiAwLjksIGRyaW5rUmF0ZTogMS4wLCBzdXBwbHlSYXRlOiAxLjUgfSxcbiAgeyBpZDogMjQsIG5hbWU6ICdGcm9zdGhhdmVuIENvdmUnLCB4OiAyMDUsIHo6IDE4NSwgcmFkaXVzOiAxNC41LCBkb2NrQW5nbGU6IC1NYXRoLlBJICsgMC43NSwgaW5pdGlhbEdhcnJpc29uOiAyLCBiaW9tZTogJ21pc3R5JywgZm9vZFJhdGU6IDEuMSwgZHJpbmtSYXRlOiAxLjMsIHN1cHBseVJhdGU6IDEuMiB9LFxuICB7IGlkOiAyNSwgbmFtZTogJ0dsYWNpZXJzcGlyZScsIHg6IDE0NSwgejogLTI4NSwgcmFkaXVzOiAxMy4wLCBkb2NrQW5nbGU6IE1hdGguUEkgLSAxLjMsIGluaXRpYWxHYXJyaXNvbjogMCwgYmlvbWU6ICdtaXN0eScsIGZvb2RSYXRlOiAxLjAsIGRyaW5rUmF0ZTogMS4zLCBzdXBwbHlSYXRlOiAxLjIgfSxcbiAgeyBpZDogMjYsIG5hbWU6ICdNYXJpZ29sZCBLZXknLCB4OiAxNDUsIHo6IDI4NSwgcmFkaXVzOiAxMy4wLCBkb2NrQW5nbGU6IC1NYXRoLlBJICsgMS4zLCBpbml0aWFsR2Fycmlzb246IDAsIGJpb21lOiAnZ29sZGVuJywgZm9vZFJhdGU6IDEuMywgZHJpbmtSYXRlOiAxLjIsIHN1cHBseVJhdGU6IDEuMCB9LFxuICB7IGlkOiAyNywgbmFtZTogJ0NyaW1zb24gQ3JhZycsIHg6IDI5MiwgejogLTEyNSwgcmFkaXVzOiAxMy41LCBkb2NrQW5nbGU6IE1hdGguUEkgLSAwLjQ1LCBpbml0aWFsR2Fycmlzb246IDAsIGJpb21lOiAndm9sY2FuaWMnLCBmb29kUmF0ZTogMC45LCBkcmlua1JhdGU6IDEuMCwgc3VwcGx5UmF0ZTogMS40IH0sXG4gIHsgaWQ6IDI4LCBuYW1lOiAnU3RhcmZpc2ggUmVlZicsIHg6IDI5MiwgejogMTI1LCByYWRpdXM6IDEzLjUsIGRvY2tBbmdsZTogLU1hdGguUEkgKyAwLjQ1LCBpbml0aWFsR2Fycmlzb246IDAsIGJpb21lOiAnY29yYWwnLCBmb29kUmF0ZTogMS4yLCBkcmlua1JhdGU6IDEuMiwgc3VwcGx5UmF0ZTogMS4xIH0sXG5dO1xuXG5leHBvcnQgY29uc3QgTU9OU1RFUl9IT01FUzogQXJyYXk8eyB4OiBudW1iZXI7IHo6IG51bWJlciB9PiA9IFtcbiAgeyB4OiAtNTIsIHo6IC0xMzAgfSxcbiAgeyB4OiA1MiwgejogLTEzMCB9LFxuICB7IHg6IC01MiwgejogMTMwIH0sXG4gIHsgeDogNTIsIHo6IDEzMCB9LFxuICB7IHg6IC0xNDUsIHo6IC0xMjAgfSxcbiAgeyB4OiAxNDUsIHo6IC0xMjAgfSxcbiAgeyB4OiAtMTQ1LCB6OiAxMjAgfSxcbiAgeyB4OiAxNDUsIHo6IDEyMCB9LFxuICB7IHg6IC0yNjAsIHo6IC0yMTAgfSxcbiAgeyB4OiAyNjAsIHo6IDIxMCB9LFxuICB7IHg6IDAsIHo6IDE5NSB9LFxuICAvLyBFeHRyYSBDb21wZXRpdGl2ZS10aWVyIHNlYSBtb25zdGVycyAoaW5kaWNlcyAxMS4uMTQpXG4gIHsgeDogMCwgejogLTE5NSB9LFxuICB7IHg6IC0yNjAsIHo6IDIxMCB9LFxuICB7IHg6IDI2MCwgejogLTIxMCB9LFxuICB7IHg6IC01NSwgejogMCB9LFxuXTtcblxuZXhwb3J0IGludGVyZmFjZSBNZXJjaGFudERlZiB7XG4gIGlkOiBudW1iZXI7XG4gIG5hbWU6IHN0cmluZztcbiAgb2ZmZXJUeXBlOiBNZXJjaGFudE9mZmVyVHlwZTtcbiAgcm91dGU6IG51bWJlcltdO1xuICBzcGVlZDogbnVtYmVyO1xuICBjcmV3OiBudW1iZXI7XG59XG5cbmV4cG9ydCBjb25zdCBNRVJDSEFOVF9ERUZTOiBNZXJjaGFudERlZltdID0gW1xuICB7IGlkOiAwLCBuYW1lOiAnU1MgR29sZGVuIEd1bGwnLCBvZmZlclR5cGU6ICdwcm92aXNpb25zJywgcm91dGU6IFs5LCA1LCAxLCA3LCAxMSwgMTUsIDEwXSwgc3BlZWQ6IDguMCwgY3JldzogNyB9LFxuICB7IGlkOiAxLCBuYW1lOiAnTVMgVHJhZGV3aW5kJywgb2ZmZXJUeXBlOiAncHJvdmlzaW9ucycsIHJvdXRlOiBbMjEsIDE4LCAxLCAxOSwgMjMsIDI3LCAyMl0sIHNwZWVkOiA4LjAsIGNyZXc6IDggfSxcbiAgeyBpZDogMiwgbmFtZTogJ1NTIFNhZmZyb24gU3RhcicsIG9mZmVyVHlwZTogJ3NoaXB3cmlnaHQnLCByb3V0ZTogWzE2LCAxMCwgNiwgMCwgMTcsIDIyLCAyOCwgMjEsIDE4LCA1LCA5LCAxNV0sIHNwZWVkOiA4LjYsIGNyZXc6IDEwIH0sXG4gIHsgaWQ6IDMsIG5hbWU6ICdNUyBJdm9yeSBDb21wYXNzJywgb2ZmZXJUeXBlOiAncnVtX2NhcmdvJywgcm91dGU6IFsxMywgMywgMjUsIDE5LCAxLCA3XSwgc3BlZWQ6IDguMywgY3JldzogNiB9LFxuICB7IGlkOiA0LCBuYW1lOiAnU1MgQW1iZXIgVGlkZScsIG9mZmVyVHlwZTogJ2dvbGRfYnV5ZXInLCByb3V0ZTogWzE0LCA0LCAyNiwgMjAsIDIsIDhdLCBzcGVlZDogOC4zLCBjcmV3OiA5IH0sXG5dO1xuXG5leHBvcnQgaW50ZXJmYWNlIFN0b3JtRGVmIHtcbiAgaWQ6IG51bWJlcjtcbiAgbmFtZTogc3RyaW5nO1xuICBvcmJpdENlbnRlclg6IG51bWJlcjtcbiAgb3JiaXRDZW50ZXJaOiBudW1iZXI7XG4gIG9yYml0UmFkaXVzWDogbnVtYmVyO1xuICBvcmJpdFJhZGl1c1o6IG51bWJlcjtcbiAgb3JiaXRQaGFzZTogbnVtYmVyO1xuICBvcmJpdFNwZWVkOiBudW1iZXI7XG4gIHJhZGl1czogbnVtYmVyO1xuICB3aW5kQW5nbGU6IG51bWJlcjtcbiAgd2luZFN0cmVuZ3RoOiBudW1iZXI7XG59XG5cbmV4cG9ydCBjb25zdCBTVE9STV9ERUZTOiBTdG9ybURlZltdID0gW1xuICB7XG4gICAgaWQ6IDAsXG4gICAgbmFtZTogJ1RlbXBlc3QgRXllJyxcbiAgICBvcmJpdENlbnRlclg6IC0xMjUsXG4gICAgb3JiaXRDZW50ZXJaOiAtNDAsXG4gICAgb3JiaXRSYWRpdXNYOiA3MCxcbiAgICBvcmJpdFJhZGl1c1o6IDk1LFxuICAgIG9yYml0UGhhc2U6IDAuNCxcbiAgICBvcmJpdFNwZWVkOiAwLjA4NSxcbiAgICByYWRpdXM6IDQ0LFxuICAgIHdpbmRBbmdsZTogMC41NSxcbiAgICB3aW5kU3RyZW5ndGg6IDkuNSxcbiAgfSxcbiAge1xuICAgIGlkOiAxLFxuICAgIG5hbWU6ICdHYWxlIE1hZWxzdHJvbScsXG4gICAgb3JiaXRDZW50ZXJYOiAxMjUsXG4gICAgb3JiaXRDZW50ZXJaOiAzNSxcbiAgICBvcmJpdFJhZGl1c1g6IDcyLFxuICAgIG9yYml0UmFkaXVzWjogOTIsXG4gICAgb3JiaXRQaGFzZTogMi4zLFxuICAgIG9yYml0U3BlZWQ6IDAuMDgsXG4gICAgcmFkaXVzOiA0NCxcbiAgICB3aW5kQW5nbGU6IC0yLjQsXG4gICAgd2luZFN0cmVuZ3RoOiA5LjUsXG4gIH0sXG4gIHtcbiAgICBpZDogMixcbiAgICBuYW1lOiAnU3F1YWxsIEZyb250JyxcbiAgICBvcmJpdENlbnRlclg6IDAsXG4gICAgb3JiaXRDZW50ZXJaOiAtMTc1LFxuICAgIG9yYml0UmFkaXVzWDogMTIwLFxuICAgIG9yYml0UmFkaXVzWjogNTUsXG4gICAgb3JiaXRQaGFzZTogNC4xLFxuICAgIG9yYml0U3BlZWQ6IDAuMDcyLFxuICAgIHJhZGl1czogNDYsXG4gICAgd2luZEFuZ2xlOiAwLjE1LFxuICAgIHdpbmRTdHJlbmd0aDogMTAuMixcbiAgfSxcbiAge1xuICAgIGlkOiAzLFxuICAgIG5hbWU6ICdBYnlzc2FsIEN5Y2xvbmUnLFxuICAgIG9yYml0Q2VudGVyWDogMCxcbiAgICBvcmJpdENlbnRlclo6IDE3NSxcbiAgICBvcmJpdFJhZGl1c1g6IDExOCxcbiAgICBvcmJpdFJhZGl1c1o6IDU1LFxuICAgIG9yYml0UGhhc2U6IDEuMixcbiAgICBvcmJpdFNwZWVkOiAwLjA3NSxcbiAgICByYWRpdXM6IDQ2LFxuICAgIHdpbmRBbmdsZTogLTIuOTUsXG4gICAgd2luZFN0cmVuZ3RoOiAxMC4yLFxuICB9LFxuICAvLyBFeHRyYSBDb21wZXRpdGl2ZS10aWVyIGR5bmFtaWMgc3Rvcm0gem9uZXMgKGluZGljZXMgNC4uNSlcbiAge1xuICAgIGlkOiA0LFxuICAgIG5hbWU6ICdWb3J0ZXggU3F1YWxsJyxcbiAgICBvcmJpdENlbnRlclg6IC0yMjUsXG4gICAgb3JiaXRDZW50ZXJaOiAwLFxuICAgIG9yYml0UmFkaXVzWDogNTUsXG4gICAgb3JiaXRSYWRpdXNaOiAxNDUsXG4gICAgb3JiaXRQaGFzZTogMC45LFxuICAgIG9yYml0U3BlZWQ6IDAuMDksXG4gICAgcmFkaXVzOiA0MixcbiAgICB3aW5kQW5nbGU6IDEuNCxcbiAgICB3aW5kU3RyZW5ndGg6IDEwLjgsXG4gIH0sXG4gIHtcbiAgICBpZDogNSxcbiAgICBuYW1lOiAnRHJlYWQgVHlwaG9vbicsXG4gICAgb3JiaXRDZW50ZXJYOiAyMjUsXG4gICAgb3JiaXRDZW50ZXJaOiAwLFxuICAgIG9yYml0UmFkaXVzWDogNTUsXG4gICAgb3JiaXRSYWRpdXNaOiAxNDUsXG4gICAgb3JiaXRQaGFzZTogMy43LFxuICAgIG9yYml0U3BlZWQ6IDAuMDksXG4gICAgcmFkaXVzOiA0MixcbiAgICB3aW5kQW5nbGU6IC0xLjY1LFxuICAgIHdpbmRTdHJlbmd0aDogMTAuOCxcbiAgfSxcbl07XG5cbmV4cG9ydCBjb25zdCBTSElQX0JBU0VfU1BFRUQgPSAxMy41O1xuZXhwb3J0IGNvbnN0IFNISVBfVFVSTl9TUEVFRCA9IDEuODU7XG5leHBvcnQgY29uc3QgU1RPUk1fVEFJTFdJTkRfQk9OVVMgPSAwLjI4O1xuZXhwb3J0IGNvbnN0IFNUT1JNX0hFQURXSU5EX1BFTkFMVFkgPSAwLjE4O1xuZXhwb3J0IGNvbnN0IFNUT1JNX0JPT1NUX0hVTExfU1RSQUlOID0gNS4wO1xuZXhwb3J0IGNvbnN0IFNUT1JNX0hVTExfRFBTID0gMi42O1xuZXhwb3J0IGNvbnN0IFNUT1JNX01PT0RfRFBTID0gMi44O1xuZXhwb3J0IGNvbnN0IERPQ0tfSU5URVJBQ1RfUkFESVVTID0gMTMuNTtcbmV4cG9ydCBjb25zdCBDQU5OT05fUkFOR0UgPSAzOC4wO1xuZXhwb3J0IGNvbnN0IEJPQVJESU5HX1JBTkdFID0gMTMuNTtcbmV4cG9ydCBjb25zdCBMT0NLX09OX1JBTkdFID0gNTYuMDtcbmV4cG9ydCBjb25zdCBMT0NLX09OX0JSRUFLX1JBTkdFID0gNzYuMDtcbmV4cG9ydCBjb25zdCBNQVhfRVNDT1JUX1NISVBTID0gMTtcbmV4cG9ydCBjb25zdCBFU0NPUlRfQ1JFV19USFJFU0hPTEQgPSAyNTtcbmV4cG9ydCBjb25zdCBTSU5LX0FOSU1fRFVSQVRJT04gPSAxLjg7XG5leHBvcnQgY29uc3QgRVNDT1JUX0NBTk5PTl9DT09MRE9XTiA9IDMuMjtcbmV4cG9ydCBjb25zdCBUUkFERV9SQU5HRSA9IDIyLjA7XG5leHBvcnQgY29uc3QgTUVSQ0hBTlRfVFJBREVfUkFOR0UgPSAyMC4wO1xuZXhwb3J0IGNvbnN0IE1PTlNURVJfQUdHUk9fUkFOR0UgPSAyNC4wO1xuZXhwb3J0IGNvbnN0IE1PTlNURVJfSElUX1JBTkdFID0gOC41O1xuXG5leHBvcnQgY29uc3QgUExBWUVSX0NBTk5PTl9DT09MRE9XTiA9IDEuNTtcbmV4cG9ydCBjb25zdCBQTEFZRVJfV0FSTklOR19DQU5OT05fQ09PTERPV04gPSAxLjU7XG5leHBvcnQgY29uc3QgU0hJUF9CT0FSRElOR19DT09MRE9XTiA9IDQuNTtcbmV4cG9ydCBjb25zdCBJU0xBTkRfUkFJRF9USUNLX1NFQyA9IDEuMTtcblxuZXhwb3J0IGNvbnN0IFNUQVJUSU5HX0ZPT0QgPSAxMjtcbmV4cG9ydCBjb25zdCBTVEFSVElOR19EUklOS1MgPSAxMDtcbmV4cG9ydCBjb25zdCBGRUVEX0ZPT0RfQ09TVCA9IDEwO1xuZXhwb3J0IGNvbnN0IEZFRURfRU5FUkdZX0dBSU4gPSAyNjtcbmV4cG9ydCBjb25zdCBEUklOS19DT1NUID0gODtcbmV4cG9ydCBjb25zdCBEUklOS19TQVRfR0FJTiA9IDI4O1xuZXhwb3J0IGNvbnN0IFVQR1JBREVfQkFTRV9DT1NUID0gMjU7XG5leHBvcnQgY29uc3QgUkVQQUlSX0NSRVdfQVNTSUdORUQgPSAzO1xuZXhwb3J0IGNvbnN0IFJFUEFJUl9IUF9QRVJfU0VDID0gOS4wO1xuZXhwb3J0IGNvbnN0IENPTE9OSVpFX01JTl9HQVJSSVNPTiA9IDM7XG5cbmV4cG9ydCBjb25zdCBUUkVBU1VSRV9JU0xBTkRfQ09VTlQgPSA2O1xuZXhwb3J0IGNvbnN0IFRSRUFTVVJFX0RJU0NPVkVSWV9SQURJVVMgPSA1Mi4wO1xuZXhwb3J0IGNvbnN0IFRSRUFTVVJFX0lOVEVSQUNUX1JBRElVUyA9IDE0LjU7XG5leHBvcnQgY29uc3QgVFJFQVNVUkVfUkVXQVJEX0dPTEQgPSAyNTA7XG5leHBvcnQgY29uc3QgVFJFQVNVUkVfUkVXQVJEX0ZPT0QgPSAxMDtcbmV4cG9ydCBjb25zdCBUUkVBU1VSRV9SRVdBUkRfRFJJTktTID0gODtcbmV4cG9ydCBjb25zdCBUUkVBU1VSRV9SRVdBUkRfU1VQUExJRVMgPSAyNTtcblxuZXhwb3J0IGNvbnN0IFRSRUFTVVJFX0lTTEFORF9OQU1FUzogc3RyaW5nW10gPSBbXG4gICdNaXN0dmVpbCBBdG9sbCcsXG4gICdTdW5rZW4gVmF1bHQgQ2F5JyxcbiAgJ0dpbGRlZCBNaXJhZ2UnLFxuICAnUmVsaWMgU2hvYWxzJyxcbiAgJ1BoYW50b20gUmVlZicsXG4gICdTb3ZlcmVpZ24gSG9hcmQnLFxuXTtcblxuLy8gT3V0LW9mLXRoZS13YXkgb3V0ZXItc2VhIGFuY2hvciBwb29scyAoNiBzZWN0b3JzLCAyIGNhbmRpZGF0ZXMgZWFjaCArIGppdHRlciwgY2xlYXIgb2YgcmVndWxhciBpc2xhbmRzKVxuZXhwb3J0IGNvbnN0IFRSRUFTVVJFX1FVQURSQU5UX0FOQ0hPUlM6IEFycmF5PEFycmF5PHsgeDogbnVtYmVyOyB6OiBudW1iZXIgfT4+ID0gW1xuICAvLyBOVyBmYXIgY29ybmVyXG4gIFtcbiAgICB7IHg6IC0yOTgsIHo6IC0yNjggfSxcbiAgICB7IHg6IC0yNTUsIHo6IC0yOTUgfSxcbiAgXSxcbiAgLy8gTm9ydGggbWlkLW91dGVyXG4gIFtcbiAgICB7IHg6IC03MiwgejogLTMwNSB9LFxuICAgIHsgeDogNzIsIHo6IC0zMDUgfSxcbiAgXSxcbiAgLy8gTkUgZmFyIGNvcm5lclxuICBbXG4gICAgeyB4OiAyOTgsIHo6IC0yNjggfSxcbiAgICB7IHg6IDI1NSwgejogLTI5NSB9LFxuICBdLFxuICAvLyBTVyBmYXIgY29ybmVyXG4gIFtcbiAgICB7IHg6IC0yOTgsIHo6IDI2OCB9LFxuICAgIHsgeDogLTI1NSwgejogMjk1IH0sXG4gIF0sXG4gIC8vIFNvdXRoIG1pZC1vdXRlclxuICBbXG4gICAgeyB4OiAtNzIsIHo6IDMwNSB9LFxuICAgIHsgeDogNzIsIHo6IDMwNSB9LFxuICBdLFxuICAvLyBTRSBmYXIgY29ybmVyXG4gIFtcbiAgICB7IHg6IDI5OCwgejogMjY4IH0sXG4gICAgeyB4OiAyNTUsIHo6IDI5NSB9LFxuICBdLFxuXTtcblxuZXhwb3J0IGNvbnN0IEFSVElGQUNUUzogUmVjb3JkPEFydGlmYWN0SWQsIEFydGlmYWN0RGVmPiA9IHtcbiAgc3dpZnRfd2luZDoge1xuICAgIGlkOiAnc3dpZnRfd2luZCcsXG4gICAgbmFtZTogJ0NvbXBhc3Mgb2YgdGhlIFN3aWZ0IFdpbmQnLFxuICAgIHNob3J0TmFtZTogJ1N3aWZ0IFdpbmQnLFxuICAgIGRlc2NyaXB0aW9uOiAnKzIwJSBiYXNlIHNoaXAgc3BlZWQgJiA1MCUgbGVzcyBib29zdCBodWxsIGRhbWFnZScsXG4gICAgY29sb3I6ICcjNWNlMWU2JyxcbiAgfSxcbiAga3Jha2VuX2Nhbm5vbjoge1xuICAgIGlkOiAna3Jha2VuX2Nhbm5vbicsXG4gICAgbmFtZTogJ0dvbGRlbiBLcmFrZW4gQ2Fubm9uJyxcbiAgICBzaG9ydE5hbWU6ICdLcmFrZW4gQ2Fubm9uJyxcbiAgICBkZXNjcmlwdGlvbjogJyszNSUgYnJvYWRzaWRlIGNhbm5vbiBkYW1hZ2UnLFxuICAgIGNvbG9yOiAnI2ZmOWY0MycsXG4gIH0sXG4gIGJvdHRvbWxlc3NfcnVtOiB7XG4gICAgaWQ6ICdib3R0b21sZXNzX3J1bScsXG4gICAgbmFtZTogJ0JvdHRvbWxlc3MgUnVtIENhc2snLFxuICAgIHNob3J0TmFtZTogJ1J1bSBDYXNrJyxcbiAgICBkZXNjcmlwdGlvbjogJ0NyZXcgbW9vZCBkZWNheXMgNTAlIHNsb3dlcicsXG4gICAgY29sb3I6ICcjYzU2Y2YwJyxcbiAgfSxcbiAgc2lyZW5faHVsbDoge1xuICAgIGlkOiAnc2lyZW5faHVsbCcsXG4gICAgbmFtZTogXCJTaXJlbidzIEh1bGwgUGxhdGluZ1wiLFxuICAgIHNob3J0TmFtZTogJ1NpcmVuIEh1bGwnLFxuICAgIGRlc2NyaXB0aW9uOiAnKzQwIG1heCBzaGlwIGhlYWx0aCAmIDUwJSBmYXN0ZXIgaHVsbCByZXBhaXJzJyxcbiAgICBjb2xvcjogJyMyZWNjNzEnLFxuICB9LFxufTtcblxuZXhwb3J0IGNvbnN0IEFSVElGQUNUX0lEUzogQXJ0aWZhY3RJZFtdID0gW1xuICAnc3dpZnRfd2luZCcsXG4gICdrcmFrZW5fY2Fubm9uJyxcbiAgJ2JvdHRvbWxlc3NfcnVtJyxcbiAgJ3NpcmVuX2h1bGwnLFxuXTtcbiIsICJpbXBvcnQgKiBhcyBUSFJFRSBmcm9tICd0aHJlZSc7XG5cbmV4cG9ydCBpbnRlcmZhY2UgV2FybXVwT3B0aW9ucyB7XG4gIHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyO1xuICBzY2VuZTogVEhSRUUuU2NlbmU7XG4gIGNhbWVyYTogVEhSRUUuQ2FtZXJhO1xuICBkZWZlcnJlZE9iamVjdHM/OiBUSFJFRS5PYmplY3QzRFtdO1xufVxuXG5leHBvcnQgYXN5bmMgZnVuY3Rpb24gd2FybXVwU2hhZGVycyh7XG4gIHJlbmRlcmVyLFxuICBzY2VuZSxcbiAgY2FtZXJhLFxuICBkZWZlcnJlZE9iamVjdHMgPSBbXSxcbn06IFdhcm11cE9wdGlvbnMpOiBQcm9taXNlPHZvaWQ+IHtcbiAgY29uc3Qgc2F2ZWRTdGF0ZTogQXJyYXk8e1xuICAgIG9iajogVEhSRUUuT2JqZWN0M0Q7XG4gICAgdmlzaWJsZTogYm9vbGVhbjtcbiAgICBmcnVzdHVtQ3VsbGVkOiBib29sZWFuO1xuICB9PiA9IFtdO1xuXG4gIGNvbnN0IGxpdmVWaXNpYmxlTGlnaHRzID0gbmV3IFNldDxUSFJFRS5MaWdodD4oKTtcbiAgc2NlbmUudHJhdmVyc2VWaXNpYmxlKChvYmopID0+IHtcbiAgICBpZiAob2JqIGluc3RhbmNlb2YgVEhSRUUuTGlnaHQpIGxpdmVWaXNpYmxlTGlnaHRzLmFkZChvYmopO1xuICB9KTtcblxuICBjb25zdCBzdGFnaW5nR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgc3RhZ2luZ0dyb3VwLm5hbWUgPSAnX1NoYWRlcldhcm11cFN0YWdpbmcnO1xuICBmb3IgKGNvbnN0IG9iaiBvZiBkZWZlcnJlZE9iamVjdHMpIHtcbiAgICBpZiAoIW9iai5wYXJlbnQpIHN0YWdpbmdHcm91cC5hZGQob2JqKTtcbiAgfVxuICBpZiAoc3RhZ2luZ0dyb3VwLmNoaWxkcmVuLmxlbmd0aCA+IDApIHNjZW5lLmFkZChzdGFnaW5nR3JvdXApO1xuXG4gIHRyeSB7XG4gICAgc2NlbmUudHJhdmVyc2UoKG9iaikgPT4ge1xuICAgICAgaWYgKG9iaiBpbnN0YW5jZW9mIFRIUkVFLkxpZ2h0KSB7XG4gICAgICAgIGlmIChvYmoudmlzaWJsZSAmJiAhbGl2ZVZpc2libGVMaWdodHMuaGFzKG9iaikpIHtcbiAgICAgICAgICBzYXZlZFN0YXRlLnB1c2goe1xuICAgICAgICAgICAgb2JqLFxuICAgICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgICBmcnVzdHVtQ3VsbGVkOiBvYmouZnJ1c3R1bUN1bGxlZCxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBvYmoudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChvYmogaW5zdGFuY2VvZiBUSFJFRS5DYW1lcmEpIHJldHVybjtcbiAgICAgIGlmICghb2JqLnZpc2libGUgfHwgb2JqLmZydXN0dW1DdWxsZWQpIHtcbiAgICAgICAgc2F2ZWRTdGF0ZS5wdXNoKHtcbiAgICAgICAgICBvYmosXG4gICAgICAgICAgdmlzaWJsZTogb2JqLnZpc2libGUsXG4gICAgICAgICAgZnJ1c3R1bUN1bGxlZDogb2JqLmZydXN0dW1DdWxsZWQsXG4gICAgICAgIH0pO1xuICAgICAgICBvYmoudmlzaWJsZSA9IHRydWU7XG4gICAgICAgIG9iai5mcnVzdHVtQ3VsbGVkID0gZmFsc2U7XG4gICAgICB9XG4gICAgfSk7XG5cbiAgICBhd2FpdCByZW5kZXJlci5jb21waWxlQXN5bmMoc2NlbmUsIGNhbWVyYSk7XG4gICAgcmVuZGVyZXIucmVuZGVyKHNjZW5lLCBjYW1lcmEpO1xuICAgIGF3YWl0IG5ldyBQcm9taXNlPHZvaWQ+KChyZXNvbHZlKSA9PiByZXF1ZXN0QW5pbWF0aW9uRnJhbWUoKCkgPT4gcmVzb2x2ZSgpKSk7XG4gIH0gZmluYWxseSB7XG4gICAgZm9yIChjb25zdCBlbnRyeSBvZiBzYXZlZFN0YXRlKSB7XG4gICAgICBlbnRyeS5vYmoudmlzaWJsZSA9IGVudHJ5LnZpc2libGU7XG4gICAgICBlbnRyeS5vYmouZnJ1c3R1bUN1bGxlZCA9IGVudHJ5LmZydXN0dW1DdWxsZWQ7XG4gICAgfVxuICAgIGlmIChzdGFnaW5nR3JvdXAucGFyZW50KSB7XG4gICAgICBmb3IgKGNvbnN0IGNoaWxkIG9mIFsuLi5zdGFnaW5nR3JvdXAuY2hpbGRyZW5dKSBzdGFnaW5nR3JvdXAucmVtb3ZlKGNoaWxkKTtcbiAgICAgIHNjZW5lLnJlbW92ZShzdGFnaW5nR3JvdXApO1xuICAgIH1cbiAgfVxufVxuIiwgImltcG9ydCB7XG4gIEFJX0NBUFRBSU5fTkFNRVMsXG4gIEFJX1BBTEVUVEUsXG4gIEFJX1NQQVdOX1BPSU5UUyxcbiAgQVJUSUZBQ1RfSURTLFxuICBBUlRJRkFDVFMsXG4gIEJPQVJESU5HX1JBTkdFLFxuICBDQU5OT05fUkFOR0UsXG4gIENPTE9OSVpFX01JTl9HQVJSSVNPTixcbiAgRElGRklDVUxUWV9TRVRUSU5HUyxcbiAgRE9DS19JTlRFUkFDVF9SQURJVVMsXG4gIERSSU5LX0NPU1QsXG4gIERSSU5LX1NBVF9HQUlOLFxuICBFU0NPUlRfQ0FOTk9OX0NPT0xET1dOLFxuICBFU0NPUlRfQ1JFV19USFJFU0hPTEQsXG4gIEZFRURfRU5FUkdZX0dBSU4sXG4gIEZFRURfRk9PRF9DT1NULFxuICBJU0xBTkRfREVGUyxcbiAgSVNMQU5EX1JBSURfVElDS19TRUMsXG4gIElTTEFORFNfVE9fV0lOLFxuICBMT0NLX09OX0JSRUFLX1JBTkdFLFxuICBMT0NLX09OX1JBTkdFLFxuICBNQVRDSF9EVVJBVElPTl9TRUMsXG4gIE1BWF9BSV9DQVBUQUlOUyxcbiAgTUFYX0VTQ09SVF9TSElQUyxcbiAgTUVSQ0hBTlRfREVGUyxcbiAgTUVSQ0hBTlRfVFJBREVfUkFOR0UsXG4gIE1PTlNURVJfQUdHUk9fUkFOR0UsXG4gIE1PTlNURVJfSElUX1JBTkdFLFxuICBNT05TVEVSX0hPTUVTLFxuICBQTEFZRVJfQ0FOTk9OX0NPT0xET1dOLFxuICBQTEFZRVJfU1RBUlRfWCxcbiAgUExBWUVSX1NUQVJUX1osXG4gIFBMQVlFUl9XQVJOSU5HX0NBTk5PTl9DT09MRE9XTixcbiAgUkVQQUlSX0NSRVdfQVNTSUdORUQsXG4gIFJFUEFJUl9IUF9QRVJfU0VDLFxuICBTSElQX0JBU0VfU1BFRUQsXG4gIFNISVBfQk9BUkRJTkdfQ09PTERPV04sXG4gIFNISVBfVFVSTl9TUEVFRCxcbiAgU0lOS19BTklNX0RVUkFUSU9OLFxuICBTVEFSVElOR19EUklOS1MsXG4gIFNUQVJUSU5HX0ZPT0QsXG4gIFNUQVJUSU5HX0dPTEQsXG4gIFNUT1JNX0JPT1NUX0hVTExfU1RSQUlOLFxuICBTVE9STV9ERUZTLFxuICBTVE9STV9IRUFEV0lORF9QRU5BTFRZLFxuICBTVE9STV9IVUxMX0RQUyxcbiAgU1RPUk1fTU9PRF9EUFMsXG4gIFNUT1JNX1RBSUxXSU5EX0JPTlVTLFxuICBUUkFERV9SQU5HRSxcbiAgVFJFQVNVUkVfRElTQ09WRVJZX1JBRElVUyxcbiAgVFJFQVNVUkVfSU5URVJBQ1RfUkFESVVTLFxuICBUUkVBU1VSRV9JU0xBTkRfTkFNRVMsXG4gIFRSRUFTVVJFX1FVQURSQU5UX0FOQ0hPUlMsXG4gIFRSRUFTVVJFX1JFV0FSRF9EUklOS1MsXG4gIFRSRUFTVVJFX1JFV0FSRF9GT09ELFxuICBUUkVBU1VSRV9SRVdBUkRfR09MRCxcbiAgVFJFQVNVUkVfUkVXQVJEX1NVUFBMSUVTLFxuICBVUEdSQURFX0JBU0VfQ09TVCxcbiAgV09STERfSEFMRl9TSVpFLFxufSBmcm9tICcuL2NvbnN0YW50cyc7XG5pbXBvcnQgdHlwZSB7XG4gIEFJQ2FwdGFpblN0YXRlLFxuICBBSURpZmZpY3VsdHksXG4gIEFJU3RyZW5ndGhUaWVyLFxuICBBcnRpZmFjdElkLFxuICBFc2NvcnRTaGlwU3RhdGUsXG4gIEdhbWVTbmFwc2hvdCxcbiAgSXNsYW5kU3RhdGUsXG4gIE1lcmNoYW50U2hpcFN0YXRlLFxuICBPd25lcklkLFxuICBQbGF5ZXJJbnB1dCxcbiAgUGxheWVyU3RhdGUsXG4gIFNjcmVlblN0YXRlLFxuICBTZWFNb25zdGVyU3RhdGUsXG4gIFNpbUV2ZW50LFxuICBTaW5raW5nU2hpcFN0YXRlLFxuICBTdG9ybVpvbmVTdGF0ZSxcbiAgVHJlYXN1cmVJc2xhbmRTdGF0ZSxcbn0gZnJvbSAnLi90eXBlcyc7XG5cbmZ1bmN0aW9uIGNsYW1wKHY6IG51bWJlciwgbG86IG51bWJlciwgaGk6IG51bWJlcik6IG51bWJlciB7XG4gIHJldHVybiB2IDwgbG8gPyBsbyA6IHYgPiBoaSA/IGhpIDogdjtcbn1cblxuZnVuY3Rpb24gZGlzdDJEKGF4OiBudW1iZXIsIGF6OiBudW1iZXIsIGJ4OiBudW1iZXIsIGJ6OiBudW1iZXIpOiBudW1iZXIge1xuICByZXR1cm4gTWF0aC5oeXBvdChheCAtIGJ4LCBheiAtIGJ6KTtcbn1cblxuZnVuY3Rpb24gbm9ybWFsaXplQW5nbGUoYTogbnVtYmVyKTogbnVtYmVyIHtcbiAgbGV0IG91dCA9IGE7XG4gIHdoaWxlIChvdXQgPiBNYXRoLlBJKSBvdXQgLT0gTWF0aC5QSSAqIDI7XG4gIHdoaWxlIChvdXQgPCAtTWF0aC5QSSkgb3V0ICs9IE1hdGguUEkgKiAyO1xuICByZXR1cm4gb3V0O1xufVxuXG5leHBvcnQgY2xhc3MgR2FtZVNpbXVsYXRpb24ge1xuICBwdWJsaWMgc2NyZWVuOiBTY3JlZW5TdGF0ZSA9ICd0aXRsZSc7XG4gIHB1YmxpYyB0aW1lUmVtYWluaW5nID0gTUFUQ0hfRFVSQVRJT05fU0VDO1xuICBwdWJsaWMgZWxhcHNlZCA9IDA7XG4gIHB1YmxpYyB3aW5uZXJJZDogT3duZXJJZCA9IC0xO1xuICBwdWJsaWMgd2luUmVhc29uID0gJyc7XG4gIHB1YmxpYyBhaUNvdW50ID0gNDtcbiAgcHVibGljIGRpZmZpY3VsdHk6IEFJRGlmZmljdWx0eSA9ICdtb2RlcmF0ZSc7XG4gIHB1YmxpYyBwbGF5ZXJDb3VudDogMSB8IDIgPSAyO1xuICBwdWJsaWMgcGxheWVyczogW1BsYXllclN0YXRlLCBQbGF5ZXJTdGF0ZV07XG4gIHB1YmxpYyBlc2NvcnRzOiBFc2NvcnRTaGlwU3RhdGVbXSA9IFtdO1xuICBwcml2YXRlIG5leHRFc2NvcnRJZCA9IDE7XG4gIHB1YmxpYyBzaW5raW5nU2hpcHM6IFNpbmtpbmdTaGlwU3RhdGVbXSA9IFtdO1xuICBwcml2YXRlIG5leHRTaW5rSWQgPSAxO1xuICBwdWJsaWMgYWlDYXB0YWluczogQUlDYXB0YWluU3RhdGVbXSA9IFtdO1xuICBwdWJsaWMgaXNsYW5kczogSXNsYW5kU3RhdGVbXSA9IFtdO1xuICBwdWJsaWMgdHJlYXN1cmVJc2xhbmRzOiBUcmVhc3VyZUlzbGFuZFN0YXRlW10gPSBbXTtcbiAgcHVibGljIG1vbnN0ZXJzOiBTZWFNb25zdGVyU3RhdGVbXSA9IFtdO1xuICBwdWJsaWMgbWVyY2hhbnRzOiBNZXJjaGFudFNoaXBTdGF0ZVtdID0gW107XG4gIHB1YmxpYyBzdG9ybXM6IFN0b3JtWm9uZVN0YXRlW10gPSBbXTtcbiAgcHVibGljIHN3ZWxsSW50ZW5zaXR5ID0gMDtcbiAgcHVibGljIHN3ZWxsQW5nbGUgPSAwLjYyO1xuICBwdWJsaWMgZXZlbnRzOiBTaW1FdmVudFtdID0gW107XG5cbiAgY29uc3RydWN0b3IoKSB7XG4gICAgdGhpcy5wbGF5ZXJzID0gW3RoaXMuY3JlYXRlUGxheWVyKDAsICdDYXB0YWluIFJvd2FuJyksIHRoaXMuY3JlYXRlUGxheWVyKDEsICdDYXB0YWluIFRob3JuZScpXTtcbiAgICB0aGlzLnJlc2V0V29ybGQoJ0NhcHRhaW4gUm93YW4nLCAnQ2FwdGFpbiBUaG9ybmUnLCA0LCAnbW9kZXJhdGUnKTtcbiAgfVxuXG4gIHByaXZhdGUgY3JlYXRlUGxheWVyKGlkOiAwIHwgMSwgbmFtZTogc3RyaW5nKTogUGxheWVyU3RhdGUge1xuICAgIGNvbnN0IHN0YXJ0WCA9IFBMQVlFUl9TVEFSVF9YW2lkXTtcbiAgICBjb25zdCBzdGFydFogPSBQTEFZRVJfU1RBUlRfWltpZF07XG4gICAgY29uc3Qgc3RhcnRZYXcgPSBpZCA9PT0gMCA/IDAuMjUgOiAtMC4yNTtcbiAgICByZXR1cm4ge1xuICAgICAgaWQsXG4gICAgICBuYW1lLFxuICAgICAgeDogc3RhcnRYLFxuICAgICAgejogc3RhcnRaLFxuICAgICAgeWF3OiBzdGFydFlhdyxcbiAgICAgIHNwZWVkOiAwLFxuICAgICAgaHA6IDEwMCxcbiAgICAgIG1heEhwOiAxMDAsXG4gICAgICBjcmV3OiAxMixcbiAgICAgIGJyYXdsSW5jYXBhY2l0YXRlZDogMCxcbiAgICAgIGJyYXdsVGltZXI6IDAsXG4gICAgICByZXBhaXJpbmc6IGZhbHNlLFxuICAgICAgcmVwYWlyVGlja1RpbWVyOiAwLFxuICAgICAgYm9vc3RIZWF0OiAwLFxuICAgICAgZm9vZDogU1RBUlRJTkdfRk9PRCxcbiAgICAgIGRyaW5rczogU1RBUlRJTkdfRFJJTktTLFxuICAgICAgc3VwcGxpZXM6IDMwLFxuICAgICAgZ29sZDogU1RBUlRJTkdfR09MRCxcbiAgICAgIHdlYXBvbnNCb251czogMCxcbiAgICAgIGVuZXJneTogODIsXG4gICAgICBzYXRpc2ZhY3Rpb246IDgwLFxuICAgICAgc3BlZWRMZXZlbDogMSxcbiAgICAgIGNhbm5vbkNvb2xkb3duOiAwLFxuICAgICAgY2Fubm9uQ29vbGRvd25NYXg6IFBMQVlFUl9DQU5OT05fQ09PTERPV04sXG4gICAgICBib2FyZGluZ0Nvb2xkb3duOiAwLFxuICAgICAgdHJhZGVDb29sZG93bjogMCxcbiAgICAgIHByaXNvbmVyc0NhcHR1cmVkOiAwLFxuICAgICAgbW9uc3RlcnNEZWZlYXRlZDogMCxcbiAgICAgIHRyYWRlc0NvbXBsZXRlZDogMCxcbiAgICAgIHRyZWFzdXJlR29sZDogMCxcbiAgICAgIGFydGlmYWN0czogW10sXG4gICAgICBzaGFrZTogMCxcbiAgICAgIGFsZXJ0OiBudWxsLFxuICAgICAgYWN0aXZlUmFpZElzbGFuZElkOiBudWxsLFxuICAgICAgY29udGV4dFByb21wdDogJycsXG4gICAgICB0dXJuVmVsOiAwLFxuICAgICAgaW5TdG9ybUludGVuc2l0eTogMCxcbiAgICAgIHN0b3JtV2luZEFsaWduOiAwLFxuICAgICAgc3Rvcm1OYW1lOiAnJyxcbiAgICAgIHN0b3JtQWxlcnRDb29sZG93bjogMCxcbiAgICAgIHdhdmVIZWF2ZTogMCxcbiAgICAgIHdhdmVQaXRjaDogMCxcbiAgICAgIHdhdmVSb2xsOiAwLFxuICAgICAgbG9ja2VkVGFyZ2V0T3duZXJJZDogbnVsbCxcbiAgICAgIHNpbmtpbmc6IG51bGwsXG4gICAgfTtcbiAgfVxuXG4gIHB1YmxpYyBoYXNBcnRpZmFjdChwOiBQbGF5ZXJTdGF0ZSwgYXJ0aWZhY3RJZDogQXJ0aWZhY3RJZCk6IGJvb2xlYW4ge1xuICAgIHJldHVybiBwLmFydGlmYWN0cy5pbmNsdWRlcyhhcnRpZmFjdElkKTtcbiAgfVxuXG4gIHByaXZhdGUgZ2VuZXJhdGVUcmVhc3VyZUlzbGFuZHMoKTogVHJlYXN1cmVJc2xhbmRTdGF0ZVtdIHtcbiAgICAvLyBTaHVmZmxlIHRoZSA0IHVuaXF1ZSBhcnRpZmFjdHMgc28gZWFjaCBtYXRjaCBhc3NpZ25zIHRoZW0gdG8gZGlmZmVyZW50IGhpZGRlbiBpc2xhbmRzXG4gICAgY29uc3Qgc2h1ZmZsZWRBcnRpZmFjdHMgPSBBUlRJRkFDVF9JRFMuc2xpY2UoKTtcbiAgICBmb3IgKGxldCBpID0gc2h1ZmZsZWRBcnRpZmFjdHMubGVuZ3RoIC0gMTsgaSA+IDA7IGktLSkge1xuICAgICAgY29uc3QgaiA9IE1hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIChpICsgMSkpO1xuICAgICAgY29uc3QgdG1wID0gc2h1ZmZsZWRBcnRpZmFjdHNbaV07XG4gICAgICBzaHVmZmxlZEFydGlmYWN0c1tpXSA9IHNodWZmbGVkQXJ0aWZhY3RzW2pdO1xuICAgICAgc2h1ZmZsZWRBcnRpZmFjdHNbal0gPSB0bXA7XG4gICAgfVxuXG4gICAgY29uc3QgcGxhY2VkOiBUcmVhc3VyZUlzbGFuZFN0YXRlW10gPSBbXTtcbiAgICBmb3IgKGxldCBxID0gMDsgcSA8IFRSRUFTVVJFX1FVQURSQU5UX0FOQ0hPUlMubGVuZ3RoOyBxKyspIHtcbiAgICAgIGNvbnN0IHBvb2wgPSBUUkVBU1VSRV9RVUFEUkFOVF9BTkNIT1JTW3FdO1xuICAgICAgY29uc3QgYmFzZSA9IHBvb2xbTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogcG9vbC5sZW5ndGgpXTtcbiAgICAgIGNvbnN0IHJhZGl1cyA9IDkuODtcblxuICAgICAgbGV0IGNob3NlblggPSBiYXNlLng7XG4gICAgICBsZXQgY2hvc2VuWiA9IGJhc2UuejtcbiAgICAgIGZvciAobGV0IGF0dGVtcHQgPSAwOyBhdHRlbXB0IDwgMjQ7IGF0dGVtcHQrKykge1xuICAgICAgICBjb25zdCBqeCA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDI4O1xuICAgICAgICBjb25zdCBqeiA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIDI4O1xuICAgICAgICBjb25zdCBjeCA9IGNsYW1wKGJhc2UueCArIGp4LCAtV09STERfSEFMRl9TSVpFICsgMjAsIFdPUkxEX0hBTEZfU0laRSAtIDIwKTtcbiAgICAgICAgY29uc3QgY3ogPSBjbGFtcChiYXNlLnogKyBqeiwgLVdPUkxEX0hBTEZfU0laRSArIDIwLCBXT1JMRF9IQUxGX1NJWkUgLSAyMCk7XG5cbiAgICAgICAgbGV0IGNsZWFyID0gdHJ1ZTtcbiAgICAgICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICAgICAgaWYgKGRpc3QyRChjeCwgY3osIGlzbC54LCBpc2wueikgPCBpc2wucmFkaXVzICsgcmFkaXVzICsgMTYpIHtcbiAgICAgICAgICAgIGNsZWFyID0gZmFsc2U7XG4gICAgICAgICAgICBicmVhaztcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgICAgaWYgKGNsZWFyKSB7XG4gICAgICAgICAgZm9yIChsZXQgcGkgPSAwOyBwaSA8IHRoaXMucGxheWVyQ291bnQ7IHBpKyspIHtcbiAgICAgICAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbcGldO1xuICAgICAgICAgICAgaWYgKGRpc3QyRChjeCwgY3osIHAueCwgcC56KSA8IDQyKSB7XG4gICAgICAgICAgICAgIGNsZWFyID0gZmFsc2U7XG4gICAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgICBpZiAoY2xlYXIpIHtcbiAgICAgICAgICBmb3IgKGNvbnN0IG90aGVyIG9mIHBsYWNlZCkge1xuICAgICAgICAgICAgaWYgKGRpc3QyRChjeCwgY3osIG90aGVyLngsIG90aGVyLnopIDwgNjApIHtcbiAgICAgICAgICAgICAgY2xlYXIgPSBmYWxzZTtcbiAgICAgICAgICAgICAgYnJlYWs7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICAgIGlmIChjbGVhcikge1xuICAgICAgICAgIGNob3NlblggPSBNYXRoLnJvdW5kKGN4ICogMTApIC8gMTA7XG4gICAgICAgICAgY2hvc2VuWiA9IE1hdGgucm91bmQoY3ogKiAxMCkgLyAxMDtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBPcmllbnQgZG9jayByb3VnaGx5IHRvd2FyZCB0aGUgbWFwIGNlbnRlciBmb3Igc21vb3RoIGFwcHJvYWNoXG4gICAgICBjb25zdCBkb2NrQW5nbGUgPSBNYXRoLmF0YW4yKC1jaG9zZW5aLCAtY2hvc2VuWCk7XG4gICAgICBwbGFjZWQucHVzaCh7XG4gICAgICAgIGlkOiBxLFxuICAgICAgICBuYW1lOiBUUkVBU1VSRV9JU0xBTkRfTkFNRVNbcV0gfHwgYEhpZGRlbiBJc2xlICR7cSArIDF9YCxcbiAgICAgICAgeDogY2hvc2VuWCxcbiAgICAgICAgejogY2hvc2VuWixcbiAgICAgICAgcmFkaXVzLFxuICAgICAgICBkb2NrQW5nbGUsXG4gICAgICAgIGRvY2tYOiBjaG9zZW5YICsgTWF0aC5jb3MoZG9ja0FuZ2xlKSAqIChyYWRpdXMgKyAzLjApLFxuICAgICAgICBkb2NrWjogY2hvc2VuWiArIE1hdGguc2luKGRvY2tBbmdsZSkgKiAocmFkaXVzICsgMy4wKSxcbiAgICAgICAgYXJ0aWZhY3RJZDogc2h1ZmZsZWRBcnRpZmFjdHNbcSAlIHNodWZmbGVkQXJ0aWZhY3RzLmxlbmd0aF0sXG4gICAgICAgIGRpc2NvdmVyZWQ6IGZhbHNlLFxuICAgICAgICBkaXNjb3ZlcmVkQnk6IC0xLFxuICAgICAgICBsb290ZWQ6IGZhbHNlLFxuICAgICAgICBsb290ZWRCeTogLTEsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICByZXR1cm4gcGxhY2VkO1xuICB9XG5cbiAgcHJpdmF0ZSBwaWNrU3RyZW5ndGhUaWVyKHdlaWdodHM6IFtudW1iZXIsIG51bWJlciwgbnVtYmVyXSk6IEFJU3RyZW5ndGhUaWVyIHtcbiAgICBjb25zdCByID0gTWF0aC5yYW5kb20oKTtcbiAgICBpZiAociA8IHdlaWdodHNbMF0pIHJldHVybiAnd2Vhayc7XG4gICAgaWYgKHIgPCB3ZWlnaHRzWzBdICsgd2VpZ2h0c1sxXSkgcmV0dXJuICdhdmVyYWdlJztcbiAgICByZXR1cm4gJ3N0cm9uZyc7XG4gIH1cblxuICBwcml2YXRlIGdlbmVyYXRlQUlDYXB0YWlucyhjb3VudDogbnVtYmVyLCBkaWZmaWN1bHR5OiBBSURpZmZpY3VsdHkpOiBBSUNhcHRhaW5TdGF0ZVtdIHtcbiAgICBjb25zdCBkaWZmQ2ZnID0gRElGRklDVUxUWV9TRVRUSU5HU1tkaWZmaWN1bHR5XTtcbiAgICBjb25zdCBuYW1lcyA9IEFJX0NBUFRBSU5fTkFNRVMuc2xpY2UoKTtcbiAgICBmb3IgKGxldCBpID0gbmFtZXMubGVuZ3RoIC0gMTsgaSA+IDA7IGktLSkge1xuICAgICAgY29uc3QgaiA9IE1hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIChpICsgMSkpO1xuICAgICAgY29uc3QgdG1wID0gbmFtZXNbaV07XG4gICAgICBuYW1lc1tpXSA9IG5hbWVzW2pdO1xuICAgICAgbmFtZXNbal0gPSB0bXA7XG4gICAgfVxuXG4gICAgY29uc3QgcmVzdWx0OiBBSUNhcHRhaW5TdGF0ZVtdID0gW107XG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCBjb3VudDsgaSsrKSB7XG4gICAgICAvLyBFbnN1cmUgdmlzaWJsZSBzdHJlbmd0aCB2YXJpZXR5IHdoZW4gc3Bhd25pbmcgbXVsdGlwbGUgQUkgc2hpcHNcbiAgICAgIGxldCB0aWVyOiBBSVN0cmVuZ3RoVGllcjtcbiAgICAgIGlmIChjb3VudCA+PSAzICYmIGkgPT09IDApIHtcbiAgICAgICAgdGllciA9IGRpZmZpY3VsdHkgPT09ICdlYXN5JyA/ICd3ZWFrJyA6IGRpZmZpY3VsdHkgPT09ICdjb21wZXRpdGl2ZScgPyAnc3Ryb25nJyA6ICdhdmVyYWdlJztcbiAgICAgIH0gZWxzZSBpZiAoY291bnQgPj0gMyAmJiBpID09PSAxKSB7XG4gICAgICAgIHRpZXIgPSBkaWZmaWN1bHR5ID09PSAnZWFzeScgPyAnYXZlcmFnZScgOiBkaWZmaWN1bHR5ID09PSAnY29tcGV0aXRpdmUnID8gJ3N0cm9uZycgOiAnc3Ryb25nJztcbiAgICAgIH0gZWxzZSBpZiAoY291bnQgPj0gNCAmJiBpID09PSBjb3VudCAtIDEpIHtcbiAgICAgICAgdGllciA9IGRpZmZpY3VsdHkgPT09ICdjb21wZXRpdGl2ZScgPyAnYXZlcmFnZScgOiAnd2Vhayc7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aWVyID0gdGhpcy5waWNrU3RyZW5ndGhUaWVyKGRpZmZDZmcudGllcldlaWdodHMpO1xuICAgICAgfVxuXG4gICAgICBjb25zdCBwYWxldHRlID0gQUlfUEFMRVRURVtpICUgQUlfUEFMRVRURS5sZW5ndGhdO1xuICAgICAgY29uc3Qgc3Bhd24gPSBBSV9TUEFXTl9QT0lOVFNbaSAlIEFJX1NQQVdOX1BPSU5UUy5sZW5ndGhdO1xuICAgICAgY29uc3Qgc3ggPSBjbGFtcChzcGF3bi54ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMTgsIC1XT1JMRF9IQUxGX1NJWkUgKyAyNiwgV09STERfSEFMRl9TSVpFIC0gMjYpO1xuICAgICAgY29uc3Qgc3ogPSBjbGFtcChzcGF3bi56ICsgKE1hdGgucmFuZG9tKCkgLSAwLjUpICogMTgsIC1XT1JMRF9IQUxGX1NJWkUgKyAyNiwgV09STERfSEFMRl9TSVpFIC0gMjYpO1xuXG4gICAgICBjb25zdCBjcmV3ID1cbiAgICAgICAgdGllciA9PT0gJ3dlYWsnXG4gICAgICAgICAgPyA2ICsgTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogNClcbiAgICAgICAgICA6IHRpZXIgPT09ICdhdmVyYWdlJ1xuICAgICAgICAgICAgPyAxMCArIE1hdGguZmxvb3IoTWF0aC5yYW5kb20oKSAqIDQpXG4gICAgICAgICAgICA6IDE0ICsgTWF0aC5mbG9vcihNYXRoLnJhbmRvbSgpICogNSk7XG4gICAgICBjb25zdCBtYXhDcmV3ID0gdGllciA9PT0gJ3dlYWsnID8gMjIgOiB0aWVyID09PSAnYXZlcmFnZScgPyAzMCA6IDQwO1xuICAgICAgY29uc3QgbWF4SHAgPSB0aWVyID09PSAnd2VhaycgPyA4NSA6IHRpZXIgPT09ICdhdmVyYWdlJyA/IDEwNSA6IDEyODtcbiAgICAgIGNvbnN0IHNraWxsID1cbiAgICAgICAgdGllciA9PT0gJ3dlYWsnXG4gICAgICAgICAgPyAwLjY1ICsgTWF0aC5yYW5kb20oKSAqIDAuMTZcbiAgICAgICAgICA6IHRpZXIgPT09ICdhdmVyYWdlJ1xuICAgICAgICAgICAgPyAwLjkwICsgTWF0aC5yYW5kb20oKSAqIDAuMThcbiAgICAgICAgICAgIDogMS4xNSArIE1hdGgucmFuZG9tKCkgKiAwLjIyO1xuICAgICAgY29uc3Qgc3BlZWRMZXZlbCA9IHRpZXIgPT09ICd3ZWFrJyA/IDEgOiB0aWVyID09PSAnYXZlcmFnZScgPyAoTWF0aC5yYW5kb20oKSA8IDAuNCA/IDIgOiAxKSA6IE1hdGgucmFuZG9tKCkgPCAwLjQ1ID8gMyA6IDI7XG5cbiAgICAgIHJlc3VsdC5wdXNoKHtcbiAgICAgICAgaWQ6IGksXG4gICAgICAgIG93bmVySWQ6IDIgKyBpLFxuICAgICAgICBuYW1lOiBuYW1lc1tpICUgbmFtZXMubGVuZ3RoXSxcbiAgICAgICAgY29sb3JIZXg6IHBhbGV0dGUuaGV4LFxuICAgICAgICBjb2xvckNzczogcGFsZXR0ZS5jc3MsXG4gICAgICAgIHRpZXIsXG4gICAgICAgIHNraWxsLFxuICAgICAgICB4OiBzeCxcbiAgICAgICAgejogc3osXG4gICAgICAgIGhvbWVYOiBzeCxcbiAgICAgICAgaG9tZVo6IHN6LFxuICAgICAgICB5YXc6IE1hdGguYXRhbjIoc3gsIHN6KSxcbiAgICAgICAgc3BlZWQ6IDAsXG4gICAgICAgIHR1cm5WZWw6IDAsXG4gICAgICAgIGhwOiBtYXhIcCxcbiAgICAgICAgbWF4SHAsXG4gICAgICAgIGNyZXcsXG4gICAgICAgIG1heENyZXcsXG4gICAgICAgIGZvb2Q6IDM1LFxuICAgICAgICBkcmlua3M6IDI4LFxuICAgICAgICBzdXBwbGllczogMzAsXG4gICAgICAgIGdvbGQ6IDU1LFxuICAgICAgICB3ZWFwb25zQm9udXM6IHRpZXIgPT09ICdzdHJvbmcnID8gMSA6IDAsXG4gICAgICAgIGVuZXJneTogOTAsXG4gICAgICAgIHNhdGlzZmFjdGlvbjogODgsXG4gICAgICAgIHNwZWVkTGV2ZWwsXG4gICAgICAgIGNhbm5vbkNvb2xkb3duOiAyLjUsXG4gICAgICAgIGJvYXJkaW5nQ29vbGRvd246IDAsXG4gICAgICAgIHRyYWRlQ29vbGRvd246IDAsXG4gICAgICAgIGFjdGl2ZVJhaWRJc2xhbmRJZDogbnVsbCxcbiAgICAgICAgdGFyZ2V0VHlwZTogJ2V4cGxvcmUnLFxuICAgICAgICB0YXJnZXRJZDogLTEsXG4gICAgICAgIHRhcmdldFg6IDAsXG4gICAgICAgIHRhcmdldFo6IDAsXG4gICAgICAgIGRlY2lzaW9uVGltZXI6IDAuNCArIGkgKiAwLjI1LFxuICAgICAgICByZXNwYXduVGltZXI6IDAsXG4gICAgICAgIGluU3Rvcm1JbnRlbnNpdHk6IDAsXG4gICAgICAgIHdhdmVIZWF2ZTogMCxcbiAgICAgICAgd2F2ZVBpdGNoOiAwLFxuICAgICAgICB3YXZlUm9sbDogMCxcbiAgICAgIH0pO1xuICAgIH1cbiAgICByZXR1cm4gcmVzdWx0O1xuICB9XG5cbiAgcHVibGljIHJlc2V0V29ybGQoXG4gICAgcDFOYW1lOiBzdHJpbmcsXG4gICAgcDJOYW1lOiBzdHJpbmcsXG4gICAgYWlDb3VudCA9IHRoaXMuYWlDb3VudCxcbiAgICBkaWZmaWN1bHR5OiBBSURpZmZpY3VsdHkgPSB0aGlzLmRpZmZpY3VsdHksXG4gICAgcGxheWVyQ291bnQ6IDEgfCAyID0gdGhpcy5wbGF5ZXJDb3VudCxcbiAgKTogdm9pZCB7XG4gICAgY29uc3QgY2xlYW4xID0gcDFOYW1lLnRyaW0oKSB8fCAnQ2FwdGFpbiBSb3dhbic7XG4gICAgY29uc3QgY2xlYW4yID0gcDJOYW1lLnRyaW0oKSB8fCAnQ2FwdGFpbiBUaG9ybmUnO1xuICAgIHRoaXMuYWlDb3VudCA9IGNsYW1wKE1hdGgucm91bmQoYWlDb3VudCksIDEsIE1BWF9BSV9DQVBUQUlOUyk7XG4gICAgdGhpcy5kaWZmaWN1bHR5ID0gZGlmZmljdWx0eTtcbiAgICB0aGlzLnBsYXllckNvdW50ID0gcGxheWVyQ291bnQgPT09IDEgPyAxIDogMjtcbiAgICBjb25zdCBkaWZmQ2ZnID0gRElGRklDVUxUWV9TRVRUSU5HU1t0aGlzLmRpZmZpY3VsdHldO1xuXG4gICAgdGhpcy5wbGF5ZXJzID0gW3RoaXMuY3JlYXRlUGxheWVyKDAsIGNsZWFuMSksIHRoaXMuY3JlYXRlUGxheWVyKDEsIGNsZWFuMildO1xuICAgIHRoaXMuZXNjb3J0cyA9IFtdO1xuICAgIHRoaXMubmV4dEVzY29ydElkID0gMTtcbiAgICB0aGlzLnNpbmtpbmdTaGlwcyA9IFtdO1xuICAgIHRoaXMubmV4dFNpbmtJZCA9IDE7XG4gICAgdGhpcy50aW1lUmVtYWluaW5nID0gTUFUQ0hfRFVSQVRJT05fU0VDO1xuICAgIHRoaXMuZWxhcHNlZCA9IDA7XG4gICAgdGhpcy53aW5uZXJJZCA9IC0xO1xuICAgIHRoaXMud2luUmVhc29uID0gJyc7XG4gICAgdGhpcy5ldmVudHMubGVuZ3RoID0gMDtcblxuICAgIHRoaXMuaXNsYW5kcyA9IElTTEFORF9ERUZTLm1hcCgoZGVmKSA9PiAoe1xuICAgICAgaWQ6IGRlZi5pZCxcbiAgICAgIG5hbWU6IGRlZi5uYW1lLFxuICAgICAgeDogZGVmLngsXG4gICAgICB6OiBkZWYueixcbiAgICAgIHJhZGl1czogZGVmLnJhZGl1cyxcbiAgICAgIGRvY2tBbmdsZTogZGVmLmRvY2tBbmdsZSxcbiAgICAgIGRvY2tYOiBkZWYueCArIE1hdGguY29zKGRlZi5kb2NrQW5nbGUpICogKGRlZi5yYWRpdXMgKyAzLjIpLFxuICAgICAgZG9ja1o6IGRlZi56ICsgTWF0aC5zaW4oZGVmLmRvY2tBbmdsZSkgKiAoZGVmLnJhZGl1cyArIDMuMiksXG4gICAgICBiaW9tZTogZGVmLmJpb21lLFxuICAgICAgZm9vZFJhdGU6IGRlZi5mb29kUmF0ZSxcbiAgICAgIGRyaW5rUmF0ZTogZGVmLmRyaW5rUmF0ZSxcbiAgICAgIHN1cHBseVJhdGU6IGRlZi5zdXBwbHlSYXRlLFxuICAgICAgb3duZXI6IC0xLFxuICAgICAgZ2Fycmlzb246IGRlZi5pbml0aWFsR2Fycmlzb24sXG4gICAgICBzdG9yZWRGb29kOiA0LFxuICAgICAgc3RvcmVkRHJpbmtzOiAzLFxuICAgICAgc3RvcmVkU3VwcGxpZXM6IDgsXG4gICAgICBkcm9wcGVkV2VhcG9uczogMCxcbiAgICAgIHVuZGVyUmFpZEJ5OiBudWxsLFxuICAgICAgcmFpZFByb2dyZXNzOiAwLFxuICAgICAgcmFpZFRpY2tUaW1lcjogMCxcbiAgICAgIGluaXRpYWxEZWZlbmRlcnM6IGRlZi5pbml0aWFsR2Fycmlzb24sXG4gICAgICByYWlkQXR0YWNrZXJTdGFydENyZXc6IDAsXG4gICAgfSkpO1xuXG4gICAgdGhpcy50cmVhc3VyZUlzbGFuZHMgPSB0aGlzLmdlbmVyYXRlVHJlYXN1cmVJc2xhbmRzKCk7XG5cbiAgICBjb25zdCBhY3RpdmVNb25zdGVySG9tZXMgPSBNT05TVEVSX0hPTUVTLnNsaWNlKDAsIGRpZmZDZmcubW9uc3RlckNvdW50KTtcbiAgICB0aGlzLm1vbnN0ZXJzID0gYWN0aXZlTW9uc3RlckhvbWVzLm1hcCgoaG9tZSwgaSkgPT4gKHtcbiAgICAgIGlkOiBpLFxuICAgICAgeDogaG9tZS54LFxuICAgICAgejogaG9tZS56LFxuICAgICAgaG9tZVg6IGhvbWUueCxcbiAgICAgIGhvbWVaOiBob21lLnosXG4gICAgICBwYXRyb2xBbmdsZTogaSAqIDEuNCxcbiAgICAgIHlhdzogMCxcbiAgICAgIGhwOiA4MCxcbiAgICAgIG1heEhwOiA4MCxcbiAgICAgIHJlc3Bhd25UaW1lcjogMCxcbiAgICAgIGF0dGFja0Nvb2xkb3duOiAwLFxuICAgICAgYm9iUGhhc2U6IGkgKiAxLjcsXG4gICAgfSkpO1xuXG4gICAgdGhpcy5tZXJjaGFudHMgPSBNRVJDSEFOVF9ERUZTLm1hcCgoZGVmKSA9PiB7XG4gICAgICBjb25zdCBzdGFydElzbCA9IHRoaXMuaXNsYW5kc1tkZWYucm91dGVbMF1dIHx8IHRoaXMuaXNsYW5kc1swXTtcbiAgICAgIGNvbnN0IG5leHRJc2wgPSB0aGlzLmlzbGFuZHNbZGVmLnJvdXRlWzEgJSBkZWYucm91dGUubGVuZ3RoXV0gfHwgdGhpcy5pc2xhbmRzWzBdO1xuICAgICAgY29uc3Qgc3ggPSBzdGFydElzbC54ICsgTWF0aC5jb3Moc3RhcnRJc2wuZG9ja0FuZ2xlKSAqIChzdGFydElzbC5yYWRpdXMgKyAxNyk7XG4gICAgICBjb25zdCBzeiA9IHN0YXJ0SXNsLnogKyBNYXRoLnNpbihzdGFydElzbC5kb2NrQW5nbGUpICogKHN0YXJ0SXNsLnJhZGl1cyArIDE3KTtcbiAgICAgIGNvbnN0IG54ID0gbmV4dElzbC54ICsgTWF0aC5jb3MobmV4dElzbC5kb2NrQW5nbGUpICogKG5leHRJc2wucmFkaXVzICsgMTcpO1xuICAgICAgY29uc3QgbnogPSBuZXh0SXNsLnogKyBNYXRoLnNpbihuZXh0SXNsLmRvY2tBbmdsZSkgKiAobmV4dElzbC5yYWRpdXMgKyAxNyk7XG4gICAgICByZXR1cm4ge1xuICAgICAgICBpZDogZGVmLmlkLFxuICAgICAgICBuYW1lOiBkZWYubmFtZSxcbiAgICAgICAgeDogY2xhbXAoc3gsIC1XT1JMRF9IQUxGX1NJWkUgKyAxNiwgV09STERfSEFMRl9TSVpFIC0gMTYpLFxuICAgICAgICB6OiBjbGFtcChzeiwgLVdPUkxEX0hBTEZfU0laRSArIDE2LCBXT1JMRF9IQUxGX1NJWkUgLSAxNiksXG4gICAgICAgIHlhdzogTWF0aC5hdGFuMigtKG54IC0gc3gpLCAtKG56IC0gc3opKSxcbiAgICAgICAgc3BlZWQ6IGRlZi5zcGVlZCxcbiAgICAgICAgY3JldzogZGVmLmNyZXcsXG4gICAgICAgIG9mZmVyVHlwZTogZGVmLm9mZmVyVHlwZSxcbiAgICAgICAgcm91dGU6IGRlZi5yb3V0ZS5zbGljZSgpLFxuICAgICAgICB3YXlwb2ludEluZGV4OiAxICUgZGVmLnJvdXRlLmxlbmd0aCxcbiAgICAgICAgZHdlbGxUaW1lcjogMS41LFxuICAgICAgICB0cmFkZUNvb2xkb3duczogWzAsIDBdLFxuICAgICAgICB3YXZlSGVhdmU6IDAsXG4gICAgICAgIHdhdmVQaXRjaDogMCxcbiAgICAgICAgd2F2ZVJvbGw6IDAsXG4gICAgICB9O1xuICAgIH0pO1xuXG4gICAgdGhpcy5zd2VsbEludGVuc2l0eSA9IDA7XG4gICAgdGhpcy5zd2VsbEFuZ2xlID0gMC42MjtcbiAgICBjb25zdCBhY3RpdmVTdG9ybURlZnMgPSBTVE9STV9ERUZTLnNsaWNlKDAsIGRpZmZDZmcuc3Rvcm1Db3VudCk7XG4gICAgdGhpcy5zdG9ybXMgPSBhY3RpdmVTdG9ybURlZnMubWFwKChkZWYsIGlkeCkgPT4ge1xuICAgICAgY29uc3QgeCA9IGNsYW1wKFxuICAgICAgICBkZWYub3JiaXRDZW50ZXJYICsgTWF0aC5jb3MoZGVmLm9yYml0UGhhc2UpICogZGVmLm9yYml0UmFkaXVzWCxcbiAgICAgICAgLVdPUkxEX0hBTEZfU0laRSArIGRlZi5yYWRpdXMgKyAxMCxcbiAgICAgICAgV09STERfSEFMRl9TSVpFIC0gZGVmLnJhZGl1cyAtIDEwLFxuICAgICAgKTtcbiAgICAgIGNvbnN0IHogPSBjbGFtcChcbiAgICAgICAgZGVmLm9yYml0Q2VudGVyWiArIE1hdGguc2luKGRlZi5vcmJpdFBoYXNlICogMS4xNSkgKiBkZWYub3JiaXRSYWRpdXNaLFxuICAgICAgICAtV09STERfSEFMRl9TSVpFICsgZGVmLnJhZGl1cyArIDEwLFxuICAgICAgICBXT1JMRF9IQUxGX1NJWkUgLSBkZWYucmFkaXVzIC0gMTAsXG4gICAgICApO1xuICAgICAgcmV0dXJuIHtcbiAgICAgICAgaWQ6IGRlZi5pZCxcbiAgICAgICAgbmFtZTogZGVmLm5hbWUsXG4gICAgICAgIHgsXG4gICAgICAgIHosXG4gICAgICAgIHJhZGl1czogZGVmLnJhZGl1cyxcbiAgICAgICAgd2luZEFuZ2xlOiBkZWYud2luZEFuZ2xlLFxuICAgICAgICB3aW5kU3RyZW5ndGg6IGRlZi53aW5kU3RyZW5ndGggKiBkaWZmQ2ZnLnN0b3JtU3RyZW5ndGhNdWx0LFxuICAgICAgICBpbnRlbnNpdHk6IDAuODUsXG4gICAgICAgIGxpZ2h0bmluZ1RpbWVyOiAyLjIgKyBpZHggKiAxLjQsXG4gICAgICAgIGxpZ2h0bmluZ0ZsYXNoOiAwLFxuICAgICAgICBvcmJpdENlbnRlclg6IGRlZi5vcmJpdENlbnRlclgsXG4gICAgICAgIG9yYml0Q2VudGVyWjogZGVmLm9yYml0Q2VudGVyWixcbiAgICAgICAgb3JiaXRSYWRpdXNYOiBkZWYub3JiaXRSYWRpdXNYLFxuICAgICAgICBvcmJpdFJhZGl1c1o6IGRlZi5vcmJpdFJhZGl1c1osXG4gICAgICAgIG9yYml0UGhhc2U6IGRlZi5vcmJpdFBoYXNlLFxuICAgICAgICBvcmJpdFNwZWVkOiBkZWYub3JiaXRTcGVlZCxcbiAgICAgIH07XG4gICAgfSk7XG5cbiAgICB0aGlzLmFpQ2FwdGFpbnMgPSB0aGlzLmdlbmVyYXRlQUlDYXB0YWlucyh0aGlzLmFpQ291bnQsIHRoaXMuZGlmZmljdWx0eSk7XG4gIH1cblxuICBwdWJsaWMgc3RhcnRNYXRjaChcbiAgICBwMU5hbWU6IHN0cmluZyxcbiAgICBwMk5hbWU6IHN0cmluZyxcbiAgICBhaUNvdW50ID0gdGhpcy5haUNvdW50LFxuICAgIGRpZmZpY3VsdHk6IEFJRGlmZmljdWx0eSA9IHRoaXMuZGlmZmljdWx0eSxcbiAgICBwbGF5ZXJDb3VudDogMSB8IDIgPSB0aGlzLnBsYXllckNvdW50LFxuICApOiB2b2lkIHtcbiAgICB0aGlzLnJlc2V0V29ybGQocDFOYW1lLCBwMk5hbWUsIGFpQ291bnQsIGRpZmZpY3VsdHksIHBsYXllckNvdW50KTtcbiAgICB0aGlzLnNjcmVlbiA9ICdwbGF5aW5nJztcbiAgICBjb25zdCBkaWZmTGFiZWwgPSBESUZGSUNVTFRZX1NFVFRJTkdTW3RoaXMuZGlmZmljdWx0eV0ubGFiZWw7XG4gICAgY29uc3QgbXNnID0gYFZveWFnZSBiZWd1biAoJHt0aGlzLmFpQ291bnR9IEFJIFJpdmFscyBcdTIwMjIgJHtkaWZmTGFiZWx9KSEgV2F0Y2ggY3JldyBjb3VudHMgJiBzdG9ybSBmcm9udHMhYDtcbiAgICB0aGlzLnNldEFsZXJ0KHRoaXMucGxheWVyc1swXSwgbXNnLCAnaW5mbycsIDQuNCk7XG4gICAgaWYgKHRoaXMucGxheWVyQ291bnQgPT09IDIpIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQodGhpcy5wbGF5ZXJzWzFdLCBtc2csICdpbmZvJywgNC40KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgZHJhaW5FdmVudHMoKTogU2ltRXZlbnRbXSB7XG4gICAgaWYgKHRoaXMuZXZlbnRzLmxlbmd0aCA9PT0gMCkgcmV0dXJuIFtdO1xuICAgIGNvbnN0IGNvcHkgPSB0aGlzLmV2ZW50cy5zbGljZSgpO1xuICAgIHRoaXMuZXZlbnRzLmxlbmd0aCA9IDA7XG4gICAgcmV0dXJuIGNvcHk7XG4gIH1cblxuICBwdWJsaWMgZ2V0QWN0aXZlQ3JldyhwOiBQbGF5ZXJTdGF0ZSk6IG51bWJlciB7XG4gICAgY29uc3QgcmVwYWlyVXNlZCA9IHAucmVwYWlyaW5nID8gTWF0aC5taW4oUkVQQUlSX0NSRVdfQVNTSUdORUQsIE1hdGgubWF4KDAsIHAuY3JldyAtIDEpKSA6IDA7XG4gICAgcmV0dXJuIE1hdGgubWF4KDAsIHAuY3JldyAtIHJlcGFpclVzZWQgLSBwLmJyYXdsSW5jYXBhY2l0YXRlZCk7XG4gIH1cblxuICBwdWJsaWMgY29tcHV0ZUNvbWJhdFBvd2VyKFxuICAgIGNyZXc6IG51bWJlcixcbiAgICBlbmVyZ3k6IG51bWJlcixcbiAgICBzYXRpc2ZhY3Rpb246IG51bWJlcixcbiAgICB3ZWFwb25zQm9udXMgPSAwLFxuICApOiBudW1iZXIge1xuICAgIGNvbnN0IGVuZXJneU11bHQgPSAwLjUgKyAwLjUgKiBjbGFtcChlbmVyZ3kgLyAxMDAsIDAsIDEpO1xuICAgIGNvbnN0IHNhdE11bHQgPSAwLjUgKyAwLjUgKiBjbGFtcChzYXRpc2ZhY3Rpb24gLyAxMDAsIDAsIDEpO1xuICAgIGNvbnN0IHdlYXBvbk11bHQgPSAxICsgd2VhcG9uc0JvbnVzICogMC4xMjtcbiAgICByZXR1cm4gY3JldyAqIGVuZXJneU11bHQgKiBzYXRNdWx0ICogd2VhcG9uTXVsdDtcbiAgfVxuXG4gIHB1YmxpYyBnZXRFc2NvcnRzQnlPd25lcihvd25lcklkOiBPd25lcklkKTogRXNjb3J0U2hpcFN0YXRlW10ge1xuICAgIHJldHVybiB0aGlzLmVzY29ydHMuZmlsdGVyKChlKSA9PiBlLm93bmVySWQgPT09IG93bmVySWQgJiYgZS5ocCA+IDApO1xuICB9XG5cbiAgcHVibGljIGdldFBsYXllckVzY29ydHMocGxheWVySWQ6IDAgfCAxKTogRXNjb3J0U2hpcFN0YXRlW10ge1xuICAgIHJldHVybiB0aGlzLmdldEVzY29ydHNCeU93bmVyKHBsYXllcklkKTtcbiAgfVxuXG4gIHB1YmxpYyBnZXRQbGF5ZXJDb21iYXRQb3dlcihwOiBQbGF5ZXJTdGF0ZSk6IG51bWJlciB7XG4gICAgY29uc3QgZXNjb3J0Qm9udXMgPSAxICsgdGhpcy5nZXRQbGF5ZXJFc2NvcnRzKHAuaWQpLmxlbmd0aCAqIDAuMTU7XG4gICAgcmV0dXJuIHRoaXMuY29tcHV0ZUNvbWJhdFBvd2VyKHRoaXMuZ2V0QWN0aXZlQ3JldyhwKSwgcC5lbmVyZ3ksIHAuc2F0aXNmYWN0aW9uLCBwLndlYXBvbnNCb251cykgKiBlc2NvcnRCb251cztcbiAgfVxuXG4gIHB1YmxpYyBnZXRMb2NrZWRUYXJnZXRJbmZvKFxuICAgIHA6IFBsYXllclN0YXRlLFxuICApOiB7IG93bmVySWQ6IE93bmVySWQ7IG5hbWU6IHN0cmluZzsgeDogbnVtYmVyOyB6OiBudW1iZXI7IGhwOiBudW1iZXI7IG1heEhwOiBudW1iZXI7IGNyZXc6IG51bWJlcjsgZGlzdDogbnVtYmVyIH0gfCBudWxsIHtcbiAgICBpZiAocC5sb2NrZWRUYXJnZXRPd25lcklkID09PSBudWxsKSByZXR1cm4gbnVsbDtcbiAgICBjb25zdCB0aWQgPSBwLmxvY2tlZFRhcmdldE93bmVySWQ7XG4gICAgaWYgKHRpZCA9PT0gMCB8fCB0aWQgPT09IDEpIHtcbiAgICAgIGlmICh0aWQgPT09IHAuaWQgfHwgdGhpcy5wbGF5ZXJDb3VudCA9PT0gMSkgcmV0dXJuIG51bGw7XG4gICAgICBjb25zdCByaXZhbCA9IHRoaXMucGxheWVyc1t0aWRdO1xuICAgICAgcmV0dXJuIHtcbiAgICAgICAgb3duZXJJZDogcml2YWwuaWQsXG4gICAgICAgIG5hbWU6IHJpdmFsLm5hbWUsXG4gICAgICAgIHg6IHJpdmFsLngsXG4gICAgICAgIHo6IHJpdmFsLnosXG4gICAgICAgIGhwOiByaXZhbC5ocCxcbiAgICAgICAgbWF4SHA6IHJpdmFsLm1heEhwLFxuICAgICAgICBjcmV3OiByaXZhbC5jcmV3LFxuICAgICAgICBkaXN0OiBkaXN0MkQocC54LCBwLnosIHJpdmFsLngsIHJpdmFsLnopLFxuICAgICAgfTtcbiAgICB9XG4gICAgY29uc3QgYWkgPSB0aGlzLmFpQ2FwdGFpbnNbdGlkIC0gMl07XG4gICAgaWYgKCFhaSB8fCBhaS5yZXNwYXduVGltZXIgPiAwKSByZXR1cm4gbnVsbDtcbiAgICByZXR1cm4ge1xuICAgICAgb3duZXJJZDogYWkub3duZXJJZCxcbiAgICAgIG5hbWU6IGFpLm5hbWUsXG4gICAgICB4OiBhaS54LFxuICAgICAgejogYWkueixcbiAgICAgIGhwOiBhaS5ocCxcbiAgICAgIG1heEhwOiBhaS5tYXhIcCxcbiAgICAgIGNyZXc6IGFpLmNyZXcsXG4gICAgICBkaXN0OiBkaXN0MkQocC54LCBwLnosIGFpLngsIGFpLnopLFxuICAgIH07XG4gIH1cblxuICBwcml2YXRlIHZhbGlkYXRlTG9ja09uKHA6IFBsYXllclN0YXRlKTogdm9pZCB7XG4gICAgaWYgKHAubG9ja2VkVGFyZ2V0T3duZXJJZCA9PT0gbnVsbCkgcmV0dXJuO1xuICAgIGNvbnN0IGluZm8gPSB0aGlzLmdldExvY2tlZFRhcmdldEluZm8ocCk7XG4gICAgaWYgKCFpbmZvIHx8IGluZm8uZGlzdCA+IExPQ0tfT05fQlJFQUtfUkFOR0UpIHtcbiAgICAgIHAubG9ja2VkVGFyZ2V0T3duZXJJZCA9IG51bGw7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHRyaWdnZXJMb2NrT24ocGxheWVySWQ6IDAgfCAxKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcbiAgICBpZiAocGxheWVySWQgPT09IDEgJiYgdGhpcy5wbGF5ZXJDb3VudCA9PT0gMSkgcmV0dXJuO1xuICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbcGxheWVySWRdO1xuXG4gICAgLy8gSWYgY3VycmVudGx5IGxvY2tlZCBvbiwgdG9nZ2xlIG9mZlxuICAgIGlmIChwLmxvY2tlZFRhcmdldE93bmVySWQgIT09IG51bGwpIHtcbiAgICAgIHAubG9ja2VkVGFyZ2V0T3duZXJJZCA9IG51bGw7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsICdUYXJnZXQgbG9jayBkaXNlbmdhZ2VkLicsICdpbmZvJywgMS41KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBGaW5kIG5lYXJlc3QgdmFsaWQgZW5lbXkgc2hpcCAocml2YWwgcGxheWVyIGluIDJQIG9yIEFJIGNhcHRhaW4pIHdpdGhpbiBMT0NLX09OX1JBTkdFXG4gICAgbGV0IGJlc3RPd25lcjogT3duZXJJZCB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0TmFtZSA9ICcnO1xuICAgIGxldCBiZXN0RGlzdCA9IExPQ0tfT05fUkFOR0U7XG5cbiAgICBpZiAodGhpcy5wbGF5ZXJDb3VudCA9PT0gMikge1xuICAgICAgY29uc3Qgcml2YWwgPSB0aGlzLnBsYXllcnNbcGxheWVySWQgPT09IDAgPyAxIDogMF07XG4gICAgICBjb25zdCByZCA9IGRpc3QyRChwLngsIHAueiwgcml2YWwueCwgcml2YWwueik7XG4gICAgICBpZiAocmQgPD0gYmVzdERpc3QpIHtcbiAgICAgICAgYmVzdERpc3QgPSByZDtcbiAgICAgICAgYmVzdE93bmVyID0gcml2YWwuaWQ7XG4gICAgICAgIGJlc3ROYW1lID0gcml2YWwubmFtZTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IGFpIG9mIHRoaXMuYWlDYXB0YWlucykge1xuICAgICAgaWYgKGFpLnJlc3Bhd25UaW1lciA+IDApIGNvbnRpbnVlO1xuICAgICAgY29uc3QgZCA9IGRpc3QyRChwLngsIHAueiwgYWkueCwgYWkueik7XG4gICAgICBpZiAoZCA8PSBiZXN0RGlzdCkge1xuICAgICAgICBiZXN0RGlzdCA9IGQ7XG4gICAgICAgIGJlc3RPd25lciA9IGFpLm93bmVySWQ7XG4gICAgICAgIGJlc3ROYW1lID0gYWkubmFtZTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAoYmVzdE93bmVyICE9PSBudWxsKSB7XG4gICAgICBwLmxvY2tlZFRhcmdldE93bmVySWQgPSBiZXN0T3duZXI7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsIGBMb2NrZWQgb250byAke2Jlc3ROYW1lfSEgQ2Fubm9ucyAmIGVzY29ydHMgZm9jdXNlZCBmb3IgY2xvc2UgcmFpZC5gLCAnaW5mbycsIDIuNCk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgJ05vIGVuZW15IGZsZWV0IGluIGxvY2stb24gcmFuZ2UgXHUyMDE0IHNhaWwgY2xvc2VyIScsICdpbmZvJywgMS44KTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgZ2V0QUlDb21iYXRQb3dlcihhaTogQUlDYXB0YWluU3RhdGUpOiBudW1iZXIge1xuICAgIGNvbnN0IGVzY29ydEJvbnVzID0gMSArIHRoaXMuZ2V0RXNjb3J0c0J5T3duZXIoYWkub3duZXJJZCkubGVuZ3RoICogMC4xNTtcbiAgICByZXR1cm4gdGhpcy5jb21wdXRlQ29tYmF0UG93ZXIoYWkuY3JldywgYWkuZW5lcmd5LCBhaS5zYXRpc2ZhY3Rpb24sIGFpLndlYXBvbnNCb251cykgKiBlc2NvcnRCb251cztcbiAgfVxuXG4gIHB1YmxpYyBnZXRJc2xhbmREZWZlbnNlUG93ZXIoaXNsOiBJc2xhbmRTdGF0ZSwgYXR0YWNrZXJPd25lcklkOiBPd25lcklkID0gLTk5KTogbnVtYmVyIHtcbiAgICBsZXQgZGVmRW5lcmd5ID0gODA7XG4gICAgbGV0IGRlZlNhdCA9IDgwO1xuICAgIGxldCBuZWFyYnlCb251cyA9IDA7XG5cbiAgICBpZiAoaXNsLm93bmVyID09PSAwIHx8IGlzbC5vd25lciA9PT0gMSkge1xuICAgICAgY29uc3Qgb3duZXJDYXAgPSB0aGlzLnBsYXllcnNbaXNsLm93bmVyXTtcbiAgICAgIGRlZkVuZXJneSA9IG93bmVyQ2FwLmVuZXJneTtcbiAgICAgIGRlZlNhdCA9IG93bmVyQ2FwLnNhdGlzZmFjdGlvbjtcbiAgICAgIGlmIChcbiAgICAgICAgaXNsLm93bmVyICE9PSBhdHRhY2tlck93bmVySWQgJiZcbiAgICAgICAgZGlzdDJEKG93bmVyQ2FwLngsIG93bmVyQ2FwLnosIGlzbC5kb2NrWCwgaXNsLmRvY2taKSA8PSBET0NLX0lOVEVSQUNUX1JBRElVUyArIDhcbiAgICAgICkge1xuICAgICAgICBuZWFyYnlCb251cyA9IHRoaXMuZ2V0UGxheWVyQ29tYmF0UG93ZXIob3duZXJDYXApICogMC43NTtcbiAgICAgIH1cbiAgICB9IGVsc2UgaWYgKGlzbC5vd25lciA+PSAyKSB7XG4gICAgICBjb25zdCBvd25lckFJID0gdGhpcy5haUNhcHRhaW5zW2lzbC5vd25lciAtIDJdO1xuICAgICAgaWYgKG93bmVyQUkgJiYgb3duZXJBSS5yZXNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICBkZWZFbmVyZ3kgPSBvd25lckFJLmVuZXJneTtcbiAgICAgICAgZGVmU2F0ID0gb3duZXJBSS5zYXRpc2ZhY3Rpb247XG4gICAgICAgIGlmIChcbiAgICAgICAgICBpc2wub3duZXIgIT09IGF0dGFja2VyT3duZXJJZCAmJlxuICAgICAgICAgIGRpc3QyRChvd25lckFJLngsIG93bmVyQUkueiwgaXNsLmRvY2tYLCBpc2wuZG9ja1opIDw9IERPQ0tfSU5URVJBQ1RfUkFESVVTICsgOFxuICAgICAgICApIHtcbiAgICAgICAgICBuZWFyYnlCb251cyA9IHRoaXMuZ2V0QUlDb21iYXRQb3dlcihvd25lckFJKSAqIDAuNzU7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICByZXR1cm4gdGhpcy5jb21wdXRlQ29tYmF0UG93ZXIoaXNsLmdhcnJpc29uLCBkZWZFbmVyZ3ksIGRlZlNhdCwgMCkgKyBuZWFyYnlCb251cztcbiAgfVxuXG4gIHByaXZhdGUgZmluZFJlc3Bhd25Mb2NhdGlvbihcbiAgICBvd25lcklkOiBPd25lcklkLFxuICAgIGZyb21YOiBudW1iZXIsXG4gICAgZnJvbVo6IG51bWJlcixcbiAgICBmYWxsYmFja1g6IG51bWJlcixcbiAgICBmYWxsYmFja1o6IG51bWJlcixcbiAgKTogeyB4OiBudW1iZXI7IHo6IG51bWJlcjsgaXNsYW5kTmFtZTogc3RyaW5nIHwgbnVsbCB9IHtcbiAgICBsZXQgYmVzdDogSXNsYW5kU3RhdGUgfCBudWxsID0gbnVsbDtcbiAgICBsZXQgYmVzdEQgPSBJbmZpbml0eTtcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiB0aGlzLmlzbGFuZHMpIHtcbiAgICAgIGlmIChpc2wub3duZXIgIT09IG93bmVySWQpIGNvbnRpbnVlO1xuICAgICAgY29uc3QgZCA9IGRpc3QyRChmcm9tWCwgZnJvbVosIGlzbC5kb2NrWCwgaXNsLmRvY2taKTtcbiAgICAgIGlmIChkIDwgYmVzdEQpIHtcbiAgICAgICAgYmVzdEQgPSBkO1xuICAgICAgICBiZXN0ID0gaXNsO1xuICAgICAgfVxuICAgIH1cbiAgICBpZiAoYmVzdCkge1xuICAgICAgcmV0dXJuIHtcbiAgICAgICAgeDogY2xhbXAoYmVzdC5kb2NrWCArIE1hdGguY29zKGJlc3QuZG9ja0FuZ2xlKSAqIDYuMCwgLVdPUkxEX0hBTEZfU0laRSArIDE0LCBXT1JMRF9IQUxGX1NJWkUgLSAxNCksXG4gICAgICAgIHo6IGNsYW1wKGJlc3QuZG9ja1ogKyBNYXRoLnNpbihiZXN0LmRvY2tBbmdsZSkgKiA2LjAsIC1XT1JMRF9IQUxGX1NJWkUgKyAxNCwgV09STERfSEFMRl9TSVpFIC0gMTQpLFxuICAgICAgICBpc2xhbmROYW1lOiBiZXN0Lm5hbWUsXG4gICAgICB9O1xuICAgIH1cbiAgICByZXR1cm4geyB4OiBmYWxsYmFja1gsIHo6IGZhbGxiYWNrWiwgaXNsYW5kTmFtZTogbnVsbCB9O1xuICB9XG5cbiAgcHVibGljIGdldE93bmVkSXNsYW5kQ291bnQob3duZXI6IE93bmVySWQpOiBudW1iZXIge1xuICAgIGxldCBjb3VudCA9IDA7XG4gICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICBpZiAoaXNsLm93bmVyID09PSBvd25lcikgY291bnQrKztcbiAgICB9XG4gICAgcmV0dXJuIGNvdW50O1xuICB9XG5cbiAgcHVibGljIGdldEltcGVyaWFsU2NvcmUob3duZXI6IDAgfCAxKTogbnVtYmVyIHtcbiAgICBjb25zdCBwID0gdGhpcy5wbGF5ZXJzW293bmVyXTtcbiAgICBjb25zdCBvd25lZCA9IHRoaXMuZ2V0T3duZWRJc2xhbmRDb3VudChvd25lcik7XG4gICAgbGV0IGdhcnJpc29uVG90YWwgPSAwO1xuICAgIGZvciAoY29uc3QgaXNsIG9mIHRoaXMuaXNsYW5kcykge1xuICAgICAgaWYgKGlzbC5vd25lciA9PT0gb3duZXIpIGdhcnJpc29uVG90YWwgKz0gaXNsLmdhcnJpc29uO1xuICAgIH1cbiAgICByZXR1cm4gKFxuICAgICAgb3duZWQgKiAxMjAgK1xuICAgICAgKHAuY3JldyArIGdhcnJpc29uVG90YWwpICogMTAgK1xuICAgICAgTWF0aC5mbG9vcihwLnN1cHBsaWVzKSArXG4gICAgICBwLnByaXNvbmVyc0NhcHR1cmVkICogMTUgK1xuICAgICAgcC50cmFkZXNDb21wbGV0ZWQgKiAxNSArXG4gICAgICBNYXRoLmZsb29yKHAuZ29sZClcbiAgICApO1xuICB9XG5cbiAgcHVibGljIGdldEFJSW1wZXJpYWxTY29yZShhaTogQUlDYXB0YWluU3RhdGUpOiBudW1iZXIge1xuICAgIGNvbnN0IG93bmVkID0gdGhpcy5nZXRPd25lZElzbGFuZENvdW50KGFpLm93bmVySWQpO1xuICAgIGxldCBnYXJyaXNvblRvdGFsID0gMDtcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiB0aGlzLmlzbGFuZHMpIHtcbiAgICAgIGlmIChpc2wub3duZXIgPT09IGFpLm93bmVySWQpIGdhcnJpc29uVG90YWwgKz0gaXNsLmdhcnJpc29uO1xuICAgIH1cbiAgICByZXR1cm4gb3duZWQgKiAxMjAgKyAoYWkuY3JldyArIGdhcnJpc29uVG90YWwpICogMTAgKyBNYXRoLmZsb29yKGFpLnN1cHBsaWVzKSArIE1hdGguZmxvb3IoYWkuZ29sZCk7XG4gIH1cblxuICBwcml2YXRlIHNldEFsZXJ0KHA6IFBsYXllclN0YXRlLCB0ZXh0OiBzdHJpbmcsIGtpbmQ6ICdkYW5nZXInIHwgJ2luZm8nLCBkdXJhdGlvbiA9IDMuNSk6IHZvaWQge1xuICAgIHAuYWxlcnQgPSB7IHRleHQsIGtpbmQsIHRpbWVyOiBkdXJhdGlvbiB9O1xuICB9XG5cbiAgcHJpdmF0ZSBuZWFyZXN0RG9jayhwOiBQbGF5ZXJTdGF0ZSk6IElzbGFuZFN0YXRlIHwgbnVsbCB7XG4gICAgbGV0IGJlc3Q6IElzbGFuZFN0YXRlIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGJlc3REaXN0ID0gRE9DS19JTlRFUkFDVF9SQURJVVM7XG4gICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICBjb25zdCBkID0gZGlzdDJEKHAueCwgcC56LCBpc2wuZG9ja1gsIGlzbC5kb2NrWik7XG4gICAgICBpZiAoZCA8PSBiZXN0RGlzdCkge1xuICAgICAgICBiZXN0RGlzdCA9IGQ7XG4gICAgICAgIGJlc3QgPSBpc2w7XG4gICAgICB9XG4gICAgfVxuICAgIHJldHVybiBiZXN0O1xuICB9XG5cbiAgcHJpdmF0ZSBuZWFyZXN0VHJlYXN1cmVEb2NrKHA6IFBsYXllclN0YXRlKTogVHJlYXN1cmVJc2xhbmRTdGF0ZSB8IG51bGwge1xuICAgIGxldCBiZXN0OiBUcmVhc3VyZUlzbGFuZFN0YXRlIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGJlc3REaXN0ID0gVFJFQVNVUkVfSU5URVJBQ1RfUkFESVVTO1xuICAgIGZvciAoY29uc3QgdGkgb2YgdGhpcy50cmVhc3VyZUlzbGFuZHMpIHtcbiAgICAgIGNvbnN0IGQgPSBkaXN0MkQocC54LCBwLnosIHRpLmRvY2tYLCB0aS5kb2NrWik7XG4gICAgICBpZiAoZCA8PSBiZXN0RGlzdCkge1xuICAgICAgICBiZXN0RGlzdCA9IGQ7XG4gICAgICAgIGJlc3QgPSB0aTtcbiAgICAgIH1cbiAgICB9XG4gICAgcmV0dXJuIGJlc3Q7XG4gIH1cblxuICBwcml2YXRlIG5lYXJlc3RNZXJjaGFudChwOiBQbGF5ZXJTdGF0ZSk6IE1lcmNoYW50U2hpcFN0YXRlIHwgbnVsbCB7XG4gICAgbGV0IGJlc3Q6IE1lcmNoYW50U2hpcFN0YXRlIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IGJlc3REaXN0ID0gTUVSQ0hBTlRfVFJBREVfUkFOR0U7XG4gICAgZm9yIChjb25zdCBtIG9mIHRoaXMubWVyY2hhbnRzKSB7XG4gICAgICBjb25zdCBkID0gZGlzdDJEKHAueCwgcC56LCBtLngsIG0ueik7XG4gICAgICBpZiAoZCA8PSBiZXN0RGlzdCkge1xuICAgICAgICBiZXN0RGlzdCA9IGQ7XG4gICAgICAgIGJlc3QgPSBtO1xuICAgICAgfVxuICAgIH1cbiAgICByZXR1cm4gYmVzdDtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyRmVlZChwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgaWYgKHAuZm9vZCA8IEZFRURfRk9PRF9DT1NUKSB7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsICdOb3QgZW5vdWdoIGZvb2QhIENvbGxlY3Qgc3VwcGxpZXMgZnJvbSB5b3VyIGlzbGFuZHMuJywgJ2RhbmdlcicsIDIuNCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHAuZm9vZCAtPSBGRUVEX0ZPT0RfQ09TVDtcbiAgICBwLmVuZXJneSA9IGNsYW1wKHAuZW5lcmd5ICsgRkVFRF9FTkVSR1lfR0FJTiwgMCwgMTAwKTtcbiAgICB0aGlzLnNldEFsZXJ0KHAsIGBDcmV3IGZlZCEgRW5lcmd5ICske0ZFRURfRU5FUkdZX0dBSU59JWAsICdpbmZvJywgMi4wKTtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NoZWVyJywgeDogcC54LCB6OiBwLnosIHBsYXllcklkIH0pO1xuICB9XG5cbiAgcHVibGljIHRyaWdnZXJEcmluayhwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgaWYgKHAuZHJpbmtzIDwgRFJJTktfQ09TVCkge1xuICAgICAgdGhpcy5zZXRBbGVydChwLCAnTm90IGVub3VnaCBydW0hIENvbGxlY3QgbW9yZSBmcm9tIHlvdXIgaXNsYW5kcy4nLCAnZGFuZ2VyJywgMi40KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG4gICAgcC5kcmlua3MgLT0gRFJJTktfQ09TVDtcbiAgICBwLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHAuc2F0aXNmYWN0aW9uICsgRFJJTktfU0FUX0dBSU4sIDAsIDEwMCk7XG4gICAgaWYgKHAuYnJhd2xJbmNhcGFjaXRhdGVkID4gMCAmJiBwLnNhdGlzZmFjdGlvbiA+PSAzNSkge1xuICAgICAgcC5icmF3bEluY2FwYWNpdGF0ZWQgPSAwO1xuICAgICAgcC5icmF3bFRpbWVyID0gMDtcbiAgICB9XG4gICAgdGhpcy5zZXRBbGVydChwLCBgUnVtIHNlcnZlZCEgTW9vZCArJHtEUklOS19TQVRfR0FJTn0lYCwgJ2luZm8nLCAyLjApO1xuICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2hlZXInLCB4OiBwLngsIHo6IHAueiwgcGxheWVySWQgfSk7XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlclJlcGFpclRvZ2dsZShwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgaWYgKHAucmVwYWlyaW5nKSB7XG4gICAgICBwLnJlcGFpcmluZyA9IGZhbHNlO1xuICAgICAgdGhpcy5zZXRBbGVydChwLCAnUmVwYWlycyBwYXVzZWQuIENyZXcgcmVhZHkgZm9yIGFjdGlvbi4nLCAnaW5mbycsIDEuOCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIGlmIChwLmhwID49IHAubWF4SHApIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgJ1NoaXAgaHVsbCBpcyBhbHJlYWR5IGF0IGZ1bGwgc3RyZW5ndGguJywgJ2luZm8nLCAxLjgpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cbiAgICBpZiAocC5jcmV3IDw9IDEpIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgJ05vdCBlbm91Z2ggY3JldyBhdmFpbGFibGUgZm9yIHJlcGFpcnMhJywgJ2RhbmdlcicsIDIuMik7XG4gICAgICByZXR1cm47XG4gICAgfVxuICAgIHAucmVwYWlyaW5nID0gdHJ1ZTtcbiAgICB0aGlzLnNldEFsZXJ0KHAsIGBVcmdlbnQgaHVsbCByZXBhaXIgc3RhcnRlZCAoJHtNYXRoLm1pbihSRVBBSVJfQ1JFV19BU1NJR05FRCwgcC5jcmV3IC0gMSl9IGNyZXcgYXNzaWduZWQpLmAsICdpbmZvJywgMi40KTtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3JlcGFpcicsIHg6IHAueCwgejogcC56LCBwbGF5ZXJJZCB9KTtcbiAgfVxuXG4gIHB1YmxpYyB0cmlnZ2VyUHJpbWFyeShwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgY29uc3Qgcml2YWwgPSB0aGlzLnBsYXllcnNbcGxheWVySWQgPT09IDAgPyAxIDogMF07XG4gICAgY29uc3QgaGFzSHVtYW5SaXZhbCA9IHRoaXMucGxheWVyQ291bnQgPT09IDI7XG4gICAgY29uc3QgdGNLZXkgPSBwbGF5ZXJJZCA9PT0gMCA/ICdUJyA6ICdQJztcblxuICAgIC8vIElmIGN1cnJlbnRseSByYWlkaW5nLCBwcmltYXJ5IHJlbWluZHMgcGxheWVyIGhvdyB0byByZXRyZWF0XG4gICAgaWYgKHAuYWN0aXZlUmFpZElzbGFuZElkICE9PSBudWxsKSB7XG4gICAgICBjb25zdCByZXRyZWF0S2V5ID0gcGxheWVySWQgPT09IDAgPyAnUScgOiAnLyc7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsIGBSYWlkIGluIHByb2dyZXNzISBQcmVzcyBbJHtyZXRyZWF0S2V5fV0gdG8gcmV0cmVhdC5gLCAnaW5mbycsIDIuMCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gMC4gQ2hlY2sgbmVhcmJ5IEhpZGRlbiBUcmVhc3VyZSBJc2xhbmQgZG9jayAtPiBndWlkZSB0byBUcmFkZS9Db2xsZWN0IGtleVxuICAgIGNvbnN0IHRyZWFzdXJlRG9jayA9IHRoaXMubmVhcmVzdFRyZWFzdXJlRG9jayhwKTtcbiAgICBpZiAodHJlYXN1cmVEb2NrKSB7XG4gICAgICBpZiAoIXRyZWFzdXJlRG9jay5sb290ZWQpIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCBgUHJlc3MgWyR7dGNLZXl9XSB0byBjb2xsZWN0IHRyZWFzdXJlIGZyb20gJHt0cmVhc3VyZURvY2submFtZX0hYCwgJ2luZm8nLCAyLjIpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCBgJHt0cmVhc3VyZURvY2submFtZX0gaGFzIGFscmVhZHkgYmVlbiBsb290ZWQuYCwgJ2luZm8nLCAyLjApO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDEuIENoZWNrIG5lYXJieSBpc2xhbmQgZG9ja1xuICAgIGNvbnN0IGRvY2sgPSB0aGlzLm5lYXJlc3REb2NrKHApO1xuICAgIGlmIChkb2NrKSB7XG4gICAgICBpZiAoZG9jay5vd25lciA9PT0gcGxheWVySWQpIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCBgRnJpZW5kbHkgaXNsYW5kISBQcmVzcyBbJHt0Y0tleX1dIHRvIGNvbGxlY3Qgc3VwcGxpZXMgJiByZWluZm9yY2UgZ2Fycmlzb24uYCwgJ2luZm8nLCAyLjIpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG5cbiAgICAgIGlmIChkb2NrLm93bmVyID09PSAtMSAmJiBkb2NrLmdhcnJpc29uID09PSAwKSB7XG4gICAgICAgIC8vIFVub2NjdXBpZWQgbmV1dHJhbCBpc2xhbmQgLT4gaW1tZWRpYXRlIGNhcHR1cmUvY29sb25pemF0aW9uXG4gICAgICAgIGNvbnN0IGxlYXZlID0gTWF0aC5taW4oQ09MT05JWkVfTUlOX0dBUlJJU09OLCBNYXRoLm1heCgxLCBwLmNyZXcgLSAyKSk7XG4gICAgICAgIGlmIChwLmNyZXcgPD0gMSkge1xuICAgICAgICAgIHRoaXMuc2V0QWxlcnQocCwgJ05vdCBlbm91Z2ggY3JldyB0byBjb2xvbml6ZSB0aGlzIGlzbGFuZCEnLCAnZGFuZ2VyJywgMi40KTtcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIH1cbiAgICAgICAgcC5jcmV3IC09IGxlYXZlO1xuICAgICAgICBkb2NrLm93bmVyID0gcGxheWVySWQ7XG4gICAgICAgIGRvY2suZ2Fycmlzb24gPSBsZWF2ZTtcbiAgICAgICAgcC5mb29kICs9IE1hdGguZmxvb3IoZG9jay5zdG9yZWRGb29kKTtcbiAgICAgICAgcC5kcmlua3MgKz0gTWF0aC5mbG9vcihkb2NrLnN0b3JlZERyaW5rcyk7XG4gICAgICAgIHAuc3VwcGxpZXMgKz0gTWF0aC5mbG9vcihkb2NrLnN0b3JlZFN1cHBsaWVzKTtcbiAgICAgICAgZG9jay5zdG9yZWRGb29kID0gMDtcbiAgICAgICAgZG9jay5zdG9yZWREcmlua3MgPSAwO1xuICAgICAgICBkb2NrLnN0b3JlZFN1cHBsaWVzID0gMDtcbiAgICAgICAgcC5zaGFrZSA9IE1hdGgubWF4KHAuc2hha2UsIDAuNTUpO1xuICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3RlcnJpdG9yeV9zaGlmdCcsIHg6IGRvY2sueCwgejogZG9jay56LCBvd25lcjogcGxheWVySWQsIHBsYXllcklkIH0pO1xuICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBkb2NrLmRvY2tYLCB6OiBkb2NrLmRvY2taLCBwbGF5ZXJJZCB9KTtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCBgJHtkb2NrLm5hbWV9IGNvbG9uaXplZCEgKCR7bGVhdmV9IGdhcnJpc29uIHN0YXRpb25lZClgLCAnaW5mbycsIDMuMCk7XG4gICAgICAgIHRoaXMuY2hlY2tXaW5Db25kaXRpb24oKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuXG4gICAgICAvLyBFbmVteSBvciBndWFyZGVkIG5ldXRyYWwgaXNsYW5kIC0+IHN0YXJ0IFJhaWQhXG4gICAgICBpZiAoZG9jay51bmRlclJhaWRCeSAhPT0gbnVsbCAmJiBkb2NrLnVuZGVyUmFpZEJ5ICE9PSBwbGF5ZXJJZCkge1xuICAgICAgICB0aGlzLnNldEFsZXJ0KHAsICdBbm90aGVyIHJhaWQgaXMgYWxyZWFkeSB1bmRlcndheSBvbiB0aGlzIGlzbGFuZCEnLCAnZGFuZ2VyJywgMi4yKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKHRoaXMuZ2V0QWN0aXZlQ3JldyhwKSA8PSAwKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgJ05vIGFjdGl2ZSBjcmV3IGF2YWlsYWJsZSB0byBmaWdodCEnLCAnZGFuZ2VyJywgMi4yKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgZG9jay51bmRlclJhaWRCeSA9IHBsYXllcklkO1xuICAgICAgZG9jay5yYWlkUHJvZ3Jlc3MgPSAwO1xuICAgICAgZG9jay5yYWlkVGlja1RpbWVyID0gMC43NTtcbiAgICAgIGRvY2suaW5pdGlhbERlZmVuZGVycyA9IE1hdGgubWF4KDEsIGRvY2suZ2Fycmlzb24pO1xuICAgICAgZG9jay5yYWlkQXR0YWNrZXJTdGFydENyZXcgPSBwLmNyZXc7XG4gICAgICBwLmFjdGl2ZVJhaWRJc2xhbmRJZCA9IGRvY2suaWQ7XG4gICAgICBwLnNwZWVkID0gMDtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFJhaWQgc3RhcnRlZCBvbiAke2RvY2submFtZX0hYCwgJ2luZm8nLCAyLjYpO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub24nLCB4OiBwLngsIHo6IHAueiwgdHg6IGRvY2sueCwgdHo6IGRvY2sueiwgcGxheWVySWQgfSk7XG5cbiAgICAgIGlmICgoZG9jay5vd25lciA9PT0gMCB8fCBkb2NrLm93bmVyID09PSAxKSAmJiBkb2NrLm93bmVyICE9PSBwbGF5ZXJJZCkge1xuICAgICAgICBjb25zdCBkZWZlbmRlciA9IHRoaXMucGxheWVyc1tkb2NrLm93bmVyXTtcbiAgICAgICAgdGhpcy5zZXRBbGVydChkZWZlbmRlciwgYEFMRVJUISAke2RvY2submFtZX0gaXMgdW5kZXIgcmFpZCFgLCAnZGFuZ2VyJywgNC41KTtcbiAgICAgICAgZGVmZW5kZXIuc2hha2UgPSBNYXRoLm1heChkZWZlbmRlci5zaGFrZSwgMC42NSk7XG4gICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnYWxlcnQnLCB4OiBkb2NrLngsIHo6IGRvY2sueiwgcGxheWVySWQ6IGRvY2sub3duZXIgfSk7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgY29uc3QgY2Fubm9uTXVsdCA9IHRoaXMuaGFzQXJ0aWZhY3QocCwgJ2tyYWtlbl9jYW5ub24nKSA/IDEuMzUgOiAxLjA7XG5cbiAgICAvLyAyLiBPcGVuLXdhdGVyIENvbWJhdDogcHJpb3JpdGl6ZSBsb2NrZWQtb24gdGFyZ2V0IGlmIGluIHJhbmdlLCBvdGhlcndpc2UgbmVhcmVzdCB2YWxpZCBlbmVteVxuICAgIGNvbnN0IGVuZ2FnZVNoaXBPd25lciA9ICh0YXJnZXRPd25lcjogT3duZXJJZCwgZGlzdDogbnVtYmVyKTogYm9vbGVhbiA9PiB7XG4gICAgICBpZiAodGFyZ2V0T3duZXIgPT09IDAgfHwgdGFyZ2V0T3duZXIgPT09IDEpIHtcbiAgICAgICAgaWYgKCFoYXNIdW1hblJpdmFsIHx8IHRhcmdldE93bmVyID09PSBwbGF5ZXJJZCkgcmV0dXJuIGZhbHNlO1xuICAgICAgICBpZiAoZGlzdCA8PSBCT0FSRElOR19SQU5HRSAmJiBwLmJvYXJkaW5nQ29vbGRvd24gPD0gMCkge1xuICAgICAgICAgIHAubG9ja2VkVGFyZ2V0T3duZXJJZCA9IHJpdmFsLmlkO1xuICAgICAgICAgIHRoaXMucmVzb2x2ZUJvYXJkaW5nKHAsIHJpdmFsKTtcbiAgICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgICAgfVxuICAgICAgICBpZiAoZGlzdCA8PSBDQU5OT05fUkFOR0UpIHtcbiAgICAgICAgICBpZiAocC5jYW5ub25Db29sZG93biA8PSAwKSB7XG4gICAgICAgICAgICBpZiAocC5sb2NrZWRUYXJnZXRPd25lcklkID09PSBudWxsKSBwLmxvY2tlZFRhcmdldE93bmVySWQgPSByaXZhbC5pZDtcbiAgICAgICAgICAgIHRoaXMuZmlyZUJyb2Fkc2lkZUF0VGFyZ2V0KHAsIHJpdmFsLngsIHJpdmFsLnosICgpID0+IHtcbiAgICAgICAgICAgICAgY29uc3QgZG1nID0gTWF0aC5yb3VuZCgoMTYgKyBwLndlYXBvbnNCb251cyAqIDMpICogY2Fubm9uTXVsdCk7XG4gICAgICAgICAgICAgIHJpdmFsLmhwID0gTWF0aC5tYXgoMCwgcml2YWwuaHAgLSBkbWcpO1xuICAgICAgICAgICAgICByaXZhbC5zaGFrZSA9IE1hdGgubWF4KHJpdmFsLnNoYWtlLCAwLjcpO1xuICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbl9oaXQnLCB4OiByaXZhbC54LCB6OiByaXZhbC56LCBwbGF5ZXJJZDogcml2YWwuaWQgfSk7XG4gICAgICAgICAgICAgIHRoaXMuc2V0QWxlcnQocml2YWwsIGBIaXQgYnkgYnJvYWRzaWRlIGZpcmUhICgtJHtkbWd9IEh1bGwpYCwgJ2RhbmdlcicsIDIuMik7XG4gICAgICAgICAgICAgIGlmIChyaXZhbC5ocCA8PSAwKSB7XG4gICAgICAgICAgICAgICAgdGhpcy5oYW5kbGVTaGlwU3VuayhyaXZhbCwgcCk7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH0pO1xuICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICB0aGlzLnNldEFsZXJ0KHAsIGBDYW5ub25zIHJlbG9hZGluZyAoJHtwLmNhbm5vbkNvb2xkb3duLnRvRml4ZWQoMSl9cykuLi5gLCAnaW5mbycsIDEuMik7XG4gICAgICAgICAgfVxuICAgICAgICAgIHJldHVybiB0cnVlO1xuICAgICAgICB9XG4gICAgICAgIHJldHVybiBmYWxzZTtcbiAgICAgIH1cblxuICAgICAgY29uc3QgYWkgPSB0aGlzLmFpQ2FwdGFpbnNbdGFyZ2V0T3duZXIgLSAyXTtcbiAgICAgIGlmICghYWkgfHwgYWkucmVzcGF3blRpbWVyID4gMCkgcmV0dXJuIGZhbHNlO1xuICAgICAgaWYgKGRpc3QgPD0gQk9BUkRJTkdfUkFOR0UgJiYgcC5ib2FyZGluZ0Nvb2xkb3duIDw9IDApIHtcbiAgICAgICAgcC5sb2NrZWRUYXJnZXRPd25lcklkID0gYWkub3duZXJJZDtcbiAgICAgICAgdGhpcy5yZXNvbHZlUGxheWVyVnNBSUJvYXJkaW5nKHAsIGFpKTtcbiAgICAgICAgcmV0dXJuIHRydWU7XG4gICAgICB9XG4gICAgICBpZiAoZGlzdCA8PSBDQU5OT05fUkFOR0UpIHtcbiAgICAgICAgaWYgKHAuY2Fubm9uQ29vbGRvd24gPD0gMCkge1xuICAgICAgICAgIGlmIChwLmxvY2tlZFRhcmdldE93bmVySWQgPT09IG51bGwpIHAubG9ja2VkVGFyZ2V0T3duZXJJZCA9IGFpLm93bmVySWQ7XG4gICAgICAgICAgdGhpcy5maXJlQnJvYWRzaWRlQXRUYXJnZXQocCwgYWkueCwgYWkueiwgKCkgPT4ge1xuICAgICAgICAgICAgY29uc3QgZG1nID0gTWF0aC5yb3VuZCgoMTggKyBwLndlYXBvbnNCb251cyAqIDMpICogY2Fubm9uTXVsdCk7XG4gICAgICAgICAgICBhaS5ocCA9IE1hdGgubWF4KDAsIGFpLmhwIC0gZG1nKTtcbiAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2Fubm9uX2hpdCcsIHg6IGFpLngsIHo6IGFpLnosIHBsYXllcklkOiBwLmlkIH0pO1xuICAgICAgICAgICAgaWYgKGFpLmhwIDw9IDApIHtcbiAgICAgICAgICAgICAgdGhpcy5oYW5kbGVBSVN1bmsoYWksIHApO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH0pO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYENhbm5vbnMgcmVsb2FkaW5nICgke3AuY2Fubm9uQ29vbGRvd24udG9GaXhlZCgxKX1zKS4uLmAsICdpbmZvJywgMS4yKTtcbiAgICAgICAgfVxuICAgICAgICByZXR1cm4gdHJ1ZTtcbiAgICAgIH1cbiAgICAgIHJldHVybiBmYWxzZTtcbiAgICB9O1xuXG4gICAgLy8gMmEuIExvY2tlZC1vbiB0YXJnZXQgYWx3YXlzIHRha2VzIHByaW9yaXR5IHdoZW4gaW4gcmFuZ2VcbiAgICB0aGlzLnZhbGlkYXRlTG9ja09uKHApO1xuICAgIGNvbnN0IGxvY2tlZCA9IHRoaXMuZ2V0TG9ja2VkVGFyZ2V0SW5mbyhwKTtcbiAgICBpZiAobG9ja2VkICYmIGxvY2tlZC5kaXN0IDw9IENBTk5PTl9SQU5HRSkge1xuICAgICAgaWYgKGVuZ2FnZVNoaXBPd25lcihsb2NrZWQub3duZXJJZCwgbG9ja2VkLmRpc3QpKSByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gMmIuIE90aGVyd2lzZSwgcGljayB0aGUgc2luZ2xlIG5lYXJlc3QgdmFsaWQgZW5lbXkgKHJpdmFsIHNoaXAsIEFJIGNhcHRhaW4sIG9yIHNlYSBtb25zdGVyKSBpbiByYW5nZVxuICAgIHR5cGUgQ2FuZGlkYXRlID1cbiAgICAgIHwgeyBraW5kOiAnc2hpcCc7IG93bmVySWQ6IE93bmVySWQ7IGRpc3Q6IG51bWJlciB9XG4gICAgICB8IHsga2luZDogJ21vbnN0ZXInOyBtb25zdGVyOiBTZWFNb25zdGVyU3RhdGU7IGRpc3Q6IG51bWJlciB9O1xuICAgIGxldCBiZXN0VGFyZ2V0OiBDYW5kaWRhdGUgfCBudWxsID0gbnVsbDtcblxuICAgIGlmIChoYXNIdW1hblJpdmFsKSB7XG4gICAgICBjb25zdCByZCA9IGRpc3QyRChwLngsIHAueiwgcml2YWwueCwgcml2YWwueik7XG4gICAgICBpZiAocmQgPD0gQ0FOTk9OX1JBTkdFKSB7XG4gICAgICAgIGJlc3RUYXJnZXQgPSB7IGtpbmQ6ICdzaGlwJywgb3duZXJJZDogcml2YWwuaWQsIGRpc3Q6IHJkIH07XG4gICAgICB9XG4gICAgfVxuXG4gICAgZm9yIChjb25zdCBhaSBvZiB0aGlzLmFpQ2FwdGFpbnMpIHtcbiAgICAgIGlmIChhaS5yZXNwYXduVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGQgPSBkaXN0MkQocC54LCBwLnosIGFpLngsIGFpLnopO1xuICAgICAgaWYgKGQgPD0gQ0FOTk9OX1JBTkdFICYmICghYmVzdFRhcmdldCB8fCBkIDwgYmVzdFRhcmdldC5kaXN0KSkge1xuICAgICAgICBiZXN0VGFyZ2V0ID0geyBraW5kOiAnc2hpcCcsIG93bmVySWQ6IGFpLm93bmVySWQsIGRpc3Q6IGQgfTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBmb3IgKGNvbnN0IG0gb2YgdGhpcy5tb25zdGVycykge1xuICAgICAgaWYgKG0uaHAgPD0gMCkgY29udGludWU7XG4gICAgICBjb25zdCBkID0gZGlzdDJEKHAueCwgcC56LCBtLngsIG0ueik7XG4gICAgICBpZiAoZCA8PSBDQU5OT05fUkFOR0UgKyA0ICYmICghYmVzdFRhcmdldCB8fCBkIDwgYmVzdFRhcmdldC5kaXN0KSkge1xuICAgICAgICBiZXN0VGFyZ2V0ID0geyBraW5kOiAnbW9uc3RlcicsIG1vbnN0ZXI6IG0sIGRpc3Q6IGQgfTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAoYmVzdFRhcmdldCkge1xuICAgICAgaWYgKGJlc3RUYXJnZXQua2luZCA9PT0gJ3NoaXAnKSB7XG4gICAgICAgIGlmIChlbmdhZ2VTaGlwT3duZXIoYmVzdFRhcmdldC5vd25lcklkLCBiZXN0VGFyZ2V0LmRpc3QpKSByZXR1cm47XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBjb25zdCBtID0gYmVzdFRhcmdldC5tb25zdGVyO1xuICAgICAgICBpZiAocC5jYW5ub25Db29sZG93biA8PSAwKSB7XG4gICAgICAgICAgdGhpcy5maXJlQnJvYWRzaWRlQXRUYXJnZXQocCwgbS54LCBtLnosICgpID0+IHtcbiAgICAgICAgICAgIGNvbnN0IGRtZyA9IE1hdGgucm91bmQoKDI4ICsgcC53ZWFwb25zQm9udXMgKiA0KSAqIGNhbm5vbk11bHQpO1xuICAgICAgICAgICAgbS5ocCAtPSBkbWc7XG4gICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbl9oaXQnLCB4OiBtLngsIHo6IG0ueiwgcGxheWVySWQgfSk7XG4gICAgICAgICAgICBpZiAobS5ocCA8PSAwKSB7XG4gICAgICAgICAgICAgIG0uaHAgPSAwO1xuICAgICAgICAgICAgICBtLnJlc3Bhd25UaW1lciA9IDI4O1xuICAgICAgICAgICAgICBwLm1vbnN0ZXJzRGVmZWF0ZWQrKztcbiAgICAgICAgICAgICAgcC5mb29kICs9IDg7XG4gICAgICAgICAgICAgIHAuc3VwcGxpZXMgKz0gMjA7XG4gICAgICAgICAgICAgIHAuZ29sZCArPSAzNTtcbiAgICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogbS54LCB6OiBtLnosIHBsYXllcklkIH0pO1xuICAgICAgICAgICAgICB0aGlzLnNldEFsZXJ0KHAsICdTZWEgbW9uc3RlciBkZWZlYXRlZCEgKzggRm9vZCwgKzIwIFN1cHBsaWVzLCArMzUgR29sZCcsICdpbmZvJywgMy4wKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9KTtcbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICB0aGlzLnNldEFsZXJ0KHAsIGBDYW5ub25zIHJlbG9hZGluZyAoJHtwLmNhbm5vbkNvb2xkb3duLnRvRml4ZWQoMSl9cykuLi5gLCAnaW5mbycsIDEuMik7XG4gICAgICAgIH1cbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDMuIElmIGFuIGVuZW15IHNoaXAgaXMgbmVhcmJ5ICh3aXRoaW4gTE9DS19PTl9SQU5HRSkgYnV0IGp1c3Qgb3V0c2lkZSBjYW5ub24gcmFuZ2UsIHdhcm4gaW5zdGVhZCBvZiBmaXJpbmcgaW50byBub3doZXJlIVxuICAgIGNvbnN0IG5lYXJPdXRPZlJhbmdlQUkgPSB0aGlzLm5lYXJlc3RBSShwLngsIHAueiwgTE9DS19PTl9SQU5HRSk7XG4gICAgY29uc3Qgcml2YWxOZWFyT3V0T2ZSYW5nZSA9XG4gICAgICBoYXNIdW1hblJpdmFsICYmIGRpc3QyRChwLngsIHAueiwgcml2YWwueCwgcml2YWwueikgPD0gTE9DS19PTl9SQU5HRSA/IHJpdmFsIDogbnVsbDtcbiAgICBpZiAobG9ja2VkIHx8IG5lYXJPdXRPZlJhbmdlQUkgfHwgcml2YWxOZWFyT3V0T2ZSYW5nZSkge1xuICAgICAgY29uc3QgdGFyZ2V0TmFtZSA9IGxvY2tlZFxuICAgICAgICA/IGxvY2tlZC5uYW1lXG4gICAgICAgIDogbmVhck91dE9mUmFuZ2VBSVxuICAgICAgICAgID8gbmVhck91dE9mUmFuZ2VBSS5uYW1lXG4gICAgICAgICAgOiByaXZhbE5lYXJPdXRPZlJhbmdlIS5uYW1lO1xuICAgICAgY29uc3QgbG9ja0tleSA9IHBsYXllcklkID09PSAwID8gJ0cnIDogJ08nO1xuICAgICAgdGhpcy5zZXRBbGVydChwLCBgJHt0YXJnZXROYW1lfSBpcyBqdXN0IG91dHNpZGUgY2Fubm9uIHJhbmdlIFx1MjAxNCBzYWlsIGNsb3NlciEgKFske2xvY2tLZXl9XSBMb2NrKWAsICdpbmZvJywgMS44KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyA0LiBPcGVuLXNlYSB3YXJuaW5nIHNob3QgLyBicm9hZHNpZGUgcHJhY3RpY2Ugb25seSB3aGVuIG5vIGVuZW1pZXMgYXJlIG5lYXJieVxuICAgIGlmIChwLmNhbm5vbkNvb2xkb3duIDw9IDApIHtcbiAgICAgIGNvbnN0IHNpZGVYID0gcC54ICsgTWF0aC5jb3MocC55YXcpICogMTQ7XG4gICAgICBjb25zdCBzaWRlWiA9IHAueiAtIE1hdGguc2luKHAueWF3KSAqIDE0O1xuICAgICAgcC5jYW5ub25Db29sZG93biA9IFBMQVlFUl9XQVJOSU5HX0NBTk5PTl9DT09MRE9XTjtcbiAgICAgIHAuY2Fubm9uQ29vbGRvd25NYXggPSBQTEFZRVJfV0FSTklOR19DQU5OT05fQ09PTERPV047XG4gICAgICBwLnNoYWtlID0gTWF0aC5tYXgocC5zaGFrZSwgMC4zNSk7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbicsIHg6IHAueCwgejogcC56LCB0eDogc2lkZVgsIHR6OiBzaWRlWiwgcGxheWVySWQgfSk7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3NwbGFzaCcsIHg6IHNpZGVYLCB6OiBzaWRlWiwgcGxheWVySWQgfSk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgYENhbm5vbnMgcmVsb2FkaW5nICgke3AuY2Fubm9uQ29vbGRvd24udG9GaXhlZCgxKX1zKS4uLmAsICdpbmZvJywgMS4yKTtcbiAgICB9XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlclRyYWRlQ29sbGVjdChwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgY29uc3Qgcml2YWwgPSB0aGlzLnBsYXllcnNbcGxheWVySWQgPT09IDAgPyAxIDogMF07XG4gICAgY29uc3QgaGFzSHVtYW5SaXZhbCA9IHRoaXMucGxheWVyQ291bnQgPT09IDI7XG5cbiAgICBpZiAocC5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwpIHtcbiAgICAgIGNvbnN0IHJldHJlYXRLZXkgPSBwbGF5ZXJJZCA9PT0gMCA/ICdRJyA6ICcvJztcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgYENhbm5vdCB0cmFkZSBvciBjb2xsZWN0IGR1cmluZyBhIHJhaWQhIFByZXNzIFske3JldHJlYXRLZXl9XSB0byByZXRyZWF0LmAsICdpbmZvJywgMi4wKTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyAxLiBDbGFpbSBIaWRkZW4gVHJlYXN1cmUgSXNsYW5kIGRvY2tcbiAgICBjb25zdCB0cmVhc3VyZURvY2sgPSB0aGlzLm5lYXJlc3RUcmVhc3VyZURvY2socCk7XG4gICAgaWYgKHRyZWFzdXJlRG9jaykge1xuICAgICAgaWYgKCF0cmVhc3VyZURvY2suZGlzY292ZXJlZCkge1xuICAgICAgICB0cmVhc3VyZURvY2suZGlzY292ZXJlZCA9IHRydWU7XG4gICAgICAgIHRyZWFzdXJlRG9jay5kaXNjb3ZlcmVkQnkgPSBwbGF5ZXJJZDtcbiAgICAgIH1cbiAgICAgIGlmICh0cmVhc3VyZURvY2subG9vdGVkKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYCR7dHJlYXN1cmVEb2NrLm5hbWV9IGhhcyBhbHJlYWR5IGJlZW4gbG9vdGVkLmAsICdpbmZvJywgMi4yKTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgdHJlYXN1cmVEb2NrLmxvb3RlZCA9IHRydWU7XG4gICAgICB0cmVhc3VyZURvY2subG9vdGVkQnkgPSBwbGF5ZXJJZDtcbiAgICAgIGNvbnN0IGFscmVhZHlIYXNBcnQgPSB0aGlzLmhhc0FydGlmYWN0KHAsIHRyZWFzdXJlRG9jay5hcnRpZmFjdElkKTtcbiAgICAgIGNvbnN0IGdvbGRHYWluID0gVFJFQVNVUkVfUkVXQVJEX0dPTEQgKyAoYWxyZWFkeUhhc0FydCA/IDE1MCA6IDApO1xuICAgICAgcC5nb2xkICs9IGdvbGRHYWluO1xuICAgICAgcC50cmVhc3VyZUdvbGQgKz0gZ29sZEdhaW47XG4gICAgICBwLmZvb2QgKz0gVFJFQVNVUkVfUkVXQVJEX0ZPT0Q7XG4gICAgICBwLmRyaW5rcyArPSBUUkVBU1VSRV9SRVdBUkRfRFJJTktTO1xuICAgICAgcC5zdXBwbGllcyArPSBUUkVBU1VSRV9SRVdBUkRfU1VQUExJRVM7XG5cbiAgICAgIGNvbnN0IGFydCA9IEFSVElGQUNUU1t0cmVhc3VyZURvY2suYXJ0aWZhY3RJZF07XG4gICAgICBpZiAoIWFscmVhZHlIYXNBcnQpIHtcbiAgICAgICAgcC5hcnRpZmFjdHMucHVzaCh0cmVhc3VyZURvY2suYXJ0aWZhY3RJZCk7XG4gICAgICAgIGlmICh0cmVhc3VyZURvY2suYXJ0aWZhY3RJZCA9PT0gJ3NpcmVuX2h1bGwnKSB7XG4gICAgICAgICAgcC5tYXhIcCArPSA0MDtcbiAgICAgICAgICBwLmhwID0gTWF0aC5taW4ocC5tYXhIcCwgcC5ocCArIDQwKTtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICBwLnNoYWtlID0gTWF0aC5tYXgocC5zaGFrZSwgMC44NSk7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHtcbiAgICAgICAgdHlwZTogJ3RyZWFzdXJlX2NsYWltJyxcbiAgICAgICAgeDogdHJlYXN1cmVEb2NrLmRvY2tYLFxuICAgICAgICB6OiB0cmVhc3VyZURvY2suZG9ja1osXG4gICAgICAgIHBsYXllcklkLFxuICAgICAgICBhcnRpZmFjdElkOiB0cmVhc3VyZURvY2suYXJ0aWZhY3RJZCxcbiAgICAgICAgbGFiZWw6IGFscmVhZHlIYXNBcnQgPyBgKyR7Z29sZEdhaW59IEdvbGQgSG9hcmQhYCA6IGArJHthcnQubmFtZX1gLFxuICAgICAgfSk7XG4gICAgICB0aGlzLnNldEFsZXJ0KFxuICAgICAgICBwLFxuICAgICAgICBhbHJlYWR5SGFzQXJ0XG4gICAgICAgICAgPyBgVHJlYXN1cmUgSG9hcmQgQ2xhaW1lZCEgKCske2dvbGRHYWlufSBHb2xkLCArJHtUUkVBU1VSRV9SRVdBUkRfRk9PRH0gRm9vZCwgKyR7VFJFQVNVUkVfUkVXQVJEX0RSSU5LU30gUnVtLCArJHtUUkVBU1VSRV9SRVdBUkRfU1VQUExJRVN9IFN1cHBsaWVzKWBcbiAgICAgICAgICA6IGBBcnRpZmFjdCBDbGFpbWVkOiAke2FydC5uYW1lfSEgKCske2dvbGRHYWlufSBHb2xkLCArJHtUUkVBU1VSRV9SRVdBUkRfRk9PRH0gRm9vZCwgKyR7VFJFQVNVUkVfUkVXQVJEX0RSSU5LU30gUnVtLCArJHtUUkVBU1VSRV9SRVdBUkRfU1VQUExJRVN9IFN1cHBsaWVzKWAsXG4gICAgICAgICdpbmZvJyxcbiAgICAgICAgNC42LFxuICAgICAgKTtcbiAgICAgIGlmIChoYXNIdW1hblJpdmFsKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgICAgcml2YWwsXG4gICAgICAgICAgYCR7cC5uYW1lfSBjbGFpbWVkIHRyZWFzdXJlIGZyb20gJHt0cmVhc3VyZURvY2submFtZX0hYCxcbiAgICAgICAgICAnZGFuZ2VyJyxcbiAgICAgICAgICAzLjYsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gMi4gQ29sbGVjdCByZXNvdXJjZXMgJiByZWluZm9yY2UgZ2Fycmlzb24gYXQgZnJpZW5kbHkgaXNsYW5kIGRvY2tcbiAgICBjb25zdCBkb2NrID0gdGhpcy5uZWFyZXN0RG9jayhwKTtcbiAgICBpZiAoZG9jayAmJiBkb2NrLm93bmVyID09PSBwbGF5ZXJJZCkge1xuICAgICAgY29uc3QgZ290Rm9vZCA9IE1hdGguZmxvb3IoZG9jay5zdG9yZWRGb29kKTtcbiAgICAgIGNvbnN0IGdvdERyaW5rcyA9IE1hdGguZmxvb3IoZG9jay5zdG9yZWREcmlua3MpO1xuICAgICAgY29uc3QgZ290U3VwID0gTWF0aC5mbG9vcihkb2NrLnN0b3JlZFN1cHBsaWVzKTtcbiAgICAgIGNvbnN0IGdvdFdlYXAgPSBkb2NrLmRyb3BwZWRXZWFwb25zO1xuICAgICAgaWYgKGdvdEZvb2QgPiAwIHx8IGdvdERyaW5rcyA+IDAgfHwgZ290U3VwID4gMCB8fCBnb3RXZWFwID4gMCkge1xuICAgICAgICBwLmZvb2QgKz0gZ290Rm9vZDtcbiAgICAgICAgcC5kcmlua3MgKz0gZ290RHJpbmtzO1xuICAgICAgICBwLnN1cHBsaWVzICs9IGdvdFN1cDtcbiAgICAgICAgcC53ZWFwb25zQm9udXMgKz0gZ290V2VhcDtcbiAgICAgICAgZG9jay5zdG9yZWRGb29kIC09IGdvdEZvb2Q7XG4gICAgICAgIGRvY2suc3RvcmVkRHJpbmtzIC09IGdvdERyaW5rcztcbiAgICAgICAgZG9jay5zdG9yZWRTdXBwbGllcyAtPSBnb3RTdXA7XG4gICAgICAgIGRvY2suZHJvcHBlZFdlYXBvbnMgPSAwO1xuICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBkb2NrLmRvY2tYLCB6OiBkb2NrLmRvY2taLCBwbGF5ZXJJZCB9KTtcbiAgICAgIH1cbiAgICAgIGlmIChwLmNyZXcgPiA0ICYmIGRvY2suZ2Fycmlzb24gPCAxNCkge1xuICAgICAgICBjb25zdCBzZW5kID0gTWF0aC5taW4oMiwgcC5jcmV3IC0gNCk7XG4gICAgICAgIHAuY3JldyAtPSBzZW5kO1xuICAgICAgICBkb2NrLmdhcnJpc29uICs9IHNlbmQ7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYCR7ZG9jay5uYW1lfTogY29sbGVjdGVkIHN1cHBsaWVzICYgc3RhdGlvbmVkICske3NlbmR9IGdhcnJpc29uIWAsICdpbmZvJywgMi42KTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYCR7ZG9jay5uYW1lfTogKyR7Z290Rm9vZH0gRm9vZCwgKyR7Z290RHJpbmtzfSBSdW0sICske2dvdFN1cH0gU3VwcGxpZXMhYCwgJ2luZm8nLCAyLjQpO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDMuIFBlYWNlZnVsIFRyYWRlIHdpdGggbmVhcmJ5IHJvYW1pbmcgTWVyY2hhbnQgU2hpcFxuICAgIGNvbnN0IG1lcmNoYW50ID0gdGhpcy5uZWFyZXN0TWVyY2hhbnQocCk7XG4gICAgaWYgKG1lcmNoYW50KSB7XG4gICAgICBpZiAobWVyY2hhbnQudHJhZGVDb29sZG93bnNbcGxheWVySWRdID4gMCkge1xuICAgICAgICB0aGlzLnNldEFsZXJ0KFxuICAgICAgICAgIHAsXG4gICAgICAgICAgYCR7bWVyY2hhbnQubmFtZX0gaXMgcmVzdG9ja2luZyBcdTIwMTQgcmVhZHkgaW4gJHtNYXRoLmNlaWwobWVyY2hhbnQudHJhZGVDb29sZG93bnNbcGxheWVySWRdKX1zYCxcbiAgICAgICAgICAnaW5mbycsXG4gICAgICAgICAgMS44LFxuICAgICAgICApO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBkZWFsID0gdGhpcy5kZXNjcmliZU1lcmNoYW50VHJhZGUocCwgbWVyY2hhbnQpO1xuICAgICAgZGVhbC5leGVjdXRlKCk7XG4gICAgICBtZXJjaGFudC50cmFkZUNvb2xkb3duc1twbGF5ZXJJZF0gPSA2LjU7XG4gICAgICBwLnRyYWRlc0NvbXBsZXRlZCArPSAxO1xuICAgICAgY29uc3QgbXggPSAocC54ICsgbWVyY2hhbnQueCkgKiAwLjU7XG4gICAgICBjb25zdCBteiA9IChwLnogKyBtZXJjaGFudC56KSAqIDAuNTtcbiAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAndHJhZGUnLCB4OiBteCwgejogbXosIHBsYXllcklkLCBsYWJlbDogZGVhbC5mbG9hdExhYmVsIH0pO1xuICAgICAgdGhpcy5zZXRBbGVydChwLCBkZWFsLmFsZXJ0VGV4dCwgJ2luZm8nLCAzLjQpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDQuIFBlYWNlZnVsIG9wZW4td2F0ZXIgVHJhZGUgd2l0aCByaXZhbCBwbGF5ZXIgY2FwdGFpbiAoMi1wbGF5ZXIgbW9kZSBvbmx5KVxuICAgIGlmIChoYXNIdW1hblJpdmFsICYmIGRpc3QyRChwLngsIHAueiwgcml2YWwueCwgcml2YWwueikgPD0gVFJBREVfUkFOR0UpIHtcbiAgICAgIGlmIChwLnRyYWRlQ29vbGRvd24gPiAwKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFRyYWRlIHJlYWR5IGluICR7TWF0aC5jZWlsKHAudHJhZGVDb29sZG93bil9cy4uLmAsICdpbmZvJywgMS42KTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgY29uc3QgZGVhbCA9IHRoaXMuZGVzY3JpYmVSaXZhbFRyYWRlKHAsIHJpdmFsKTtcbiAgICAgIGRlYWwuZXhlY3V0ZSgpO1xuICAgICAgcC50cmFkZUNvb2xkb3duID0gOC4wO1xuICAgICAgcml2YWwudHJhZGVDb29sZG93biA9IDguMDtcbiAgICAgIHAudHJhZGVzQ29tcGxldGVkICs9IDE7XG4gICAgICByaXZhbC50cmFkZXNDb21wbGV0ZWQgKz0gMTtcbiAgICAgIGNvbnN0IG14ID0gKHAueCArIHJpdmFsLngpICogMC41O1xuICAgICAgY29uc3QgbXogPSAocC56ICsgcml2YWwueikgKiAwLjU7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3RyYWRlJywgeDogbXgsIHo6IG16LCBwbGF5ZXJJZDogcC5pZCwgbGFiZWw6IGRlYWwuaW5pdEZsb2F0IH0pO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICd0cmFkZScsIHg6IHJpdmFsLngsIHo6IHJpdmFsLnosIHBsYXllcklkOiByaXZhbC5pZCwgbGFiZWw6IGRlYWwucGFydG5lckZsb2F0IH0pO1xuICAgICAgdGhpcy5zZXRBbGVydChwLCBkZWFsLmluaXRBbGVydCwgJ2luZm8nLCAzLjQpO1xuICAgICAgdGhpcy5zZXRBbGVydChyaXZhbCwgZGVhbC5wYXJ0bmVyQWxlcnQsICdpbmZvJywgMy40KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyA1LiBQZWFjZWZ1bCBvcGVuLXdhdGVyIFRyYWRlIHdpdGggbmVhcmJ5IEFJIENhcHRhaW5cbiAgICBjb25zdCBuZWFyQUkgPSB0aGlzLm5lYXJlc3RBSShwLngsIHAueiwgVFJBREVfUkFOR0UpO1xuICAgIGlmIChuZWFyQUkpIHtcbiAgICAgIGlmIChwLnRyYWRlQ29vbGRvd24gPiAwKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFRyYWRlIHJlYWR5IGluICR7TWF0aC5jZWlsKHAudHJhZGVDb29sZG93bil9cy4uLmAsICdpbmZvJywgMS42KTtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgcC5nb2xkICs9IDIwO1xuICAgICAgcC5zdXBwbGllcyArPSAxMjtcbiAgICAgIHAuc2F0aXNmYWN0aW9uID0gY2xhbXAocC5zYXRpc2ZhY3Rpb24gKyAxMCwgMCwgMTAwKTtcbiAgICAgIG5lYXJBSS5nb2xkICs9IDIwO1xuICAgICAgbmVhckFJLnN1cHBsaWVzICs9IDEyO1xuICAgICAgcC50cmFkZUNvb2xkb3duID0gOC4wO1xuICAgICAgbmVhckFJLnRyYWRlQ29vbGRvd24gPSA4LjA7XG4gICAgICBwLnRyYWRlc0NvbXBsZXRlZCArPSAxO1xuICAgICAgY29uc3QgbXggPSAocC54ICsgbmVhckFJLngpICogMC41O1xuICAgICAgY29uc3QgbXogPSAocC56ICsgbmVhckFJLnopICogMC41O1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICd0cmFkZScsIHg6IG14LCB6OiBteiwgcGxheWVySWQ6IHAuaWQsIGxhYmVsOiAnKzIwIEdvbGQsICsxMiBTdXBwbGllcycgfSk7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsIGBQZWFjZWZ1bCB0cmFkZSB3aXRoICR7bmVhckFJLm5hbWV9ISArMjAgR29sZCwgKzEyIFN1cHBsaWVzLCArMTAlIE1vb2RgLCAnaW5mbycsIDMuMik7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdGhpcy5zZXRBbGVydChwLCAnU2FpbCBuZWFyIGEgZnJpZW5kbHkgZG9jaywgVHJlYXN1cmUgSXNsYW5kLCBNZXJjaGFudCwgb3IgU2hpcCB0byB0cmFkZSBvciBjb2xsZWN0LicsICdpbmZvJywgMi4yKTtcbiAgfVxuXG4gIHByaXZhdGUgZGVzY3JpYmVNZXJjaGFudFRyYWRlKFxuICAgIHA6IFBsYXllclN0YXRlLFxuICAgIG06IE1lcmNoYW50U2hpcFN0YXRlLFxuICApOiB7IHByb21wdDogc3RyaW5nOyBmbG9hdExhYmVsOiBzdHJpbmc7IGFsZXJ0VGV4dDogc3RyaW5nOyBleGVjdXRlOiAoKSA9PiB2b2lkIH0ge1xuICAgIGlmIChtLm9mZmVyVHlwZSA9PT0gJ3Byb3Zpc2lvbnMnKSB7XG4gICAgICBpZiAocC5nb2xkID49IDMwKSB7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgcHJvbXB0OiAnQnV5ICsxMiBGb29kICYgKzEwIFJ1bSAoMzAgR29sZCknLFxuICAgICAgICAgIGZsb2F0TGFiZWw6ICcrMTIgRm9vZCwgKzEwIFJ1bScsXG4gICAgICAgICAgYWxlcnRUZXh0OiBgVHJhZGVkIHdpdGggJHttLm5hbWV9OiAtMzAgR29sZCBmb3IgKzEyIEZvb2QgJiArMTAgUnVtIWAsXG4gICAgICAgICAgZXhlY3V0ZTogKCkgPT4ge1xuICAgICAgICAgICAgcC5nb2xkIC09IDMwO1xuICAgICAgICAgICAgcC5mb29kICs9IDEyO1xuICAgICAgICAgICAgcC5kcmlua3MgKz0gMTA7XG4gICAgICAgICAgICBwLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHAuc2F0aXNmYWN0aW9uICsgNiwgMCwgMTAwKTtcbiAgICAgICAgICB9LFxuICAgICAgICB9O1xuICAgICAgfVxuICAgICAgaWYgKHAuc3VwcGxpZXMgPj0gMTUpIHtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICBwcm9tcHQ6ICdTZWxsIDE1IFN1cHBsaWVzIGZvciArNDAgR29sZCcsXG4gICAgICAgICAgZmxvYXRMYWJlbDogJys0MCBHb2xkJyxcbiAgICAgICAgICBhbGVydFRleHQ6IGBTb2xkIDE1IFN1cHBsaWVzIHRvICR7bS5uYW1lfSBmb3IgKzQwIEdvbGQhYCxcbiAgICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgICBwLnN1cHBsaWVzIC09IDE1O1xuICAgICAgICAgICAgcC5nb2xkICs9IDQwO1xuICAgICAgICAgIH0sXG4gICAgICAgIH07XG4gICAgICB9XG4gICAgICByZXR1cm4ge1xuICAgICAgICBwcm9tcHQ6ICdNZXJjaGFudCBBaWQgKCs1IEZvb2QsICs0IFJ1bSwgKzE1IEdvbGQpJyxcbiAgICAgICAgZmxvYXRMYWJlbDogJysxNSBHb2xkLCArNSBGb29kJyxcbiAgICAgICAgYWxlcnRUZXh0OiBgJHttLm5hbWV9IHNoYXJlZCBlbWVyZ2VuY3kgcmF0aW9uczogKzUgRm9vZCwgKzQgUnVtLCArMTUgR29sZCFgLFxuICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgcC5mb29kICs9IDU7XG4gICAgICAgICAgcC5kcmlua3MgKz0gNDtcbiAgICAgICAgICBwLmdvbGQgKz0gMTU7XG4gICAgICAgIH0sXG4gICAgICB9O1xuICAgIH1cblxuICAgIGlmIChtLm9mZmVyVHlwZSA9PT0gJ3NoaXB3cmlnaHQnKSB7XG4gICAgICBpZiAocC5nb2xkID49IDM1KSB7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgcHJvbXB0OiAnQnV5ICsyNSBTdXBwbGllcyAmICsyNSBIdWxsICgzNSBHb2xkKScsXG4gICAgICAgICAgZmxvYXRMYWJlbDogJysyNSBTdXBwbGllcywgKzI1IEh1bGwnLFxuICAgICAgICAgIGFsZXJ0VGV4dDogYFRyYWRlZCB3aXRoICR7bS5uYW1lfTogLTM1IEdvbGQgZm9yICsyNSBTdXBwbGllcyAmICsyNSBIdWxsIWAsXG4gICAgICAgICAgZXhlY3V0ZTogKCkgPT4ge1xuICAgICAgICAgICAgcC5nb2xkIC09IDM1O1xuICAgICAgICAgICAgcC5zdXBwbGllcyArPSAyNTtcbiAgICAgICAgICAgIHAuaHAgPSBNYXRoLm1pbihwLm1heEhwLCBwLmhwICsgMjUpO1xuICAgICAgICAgIH0sXG4gICAgICAgIH07XG4gICAgICB9XG4gICAgICBpZiAocC5mb29kID49IDE1KSB7XG4gICAgICAgIHJldHVybiB7XG4gICAgICAgICAgcHJvbXB0OiAnU2VsbCAxNSBGb29kIGZvciArMzUgR29sZCcsXG4gICAgICAgICAgZmxvYXRMYWJlbDogJyszNSBHb2xkJyxcbiAgICAgICAgICBhbGVydFRleHQ6IGBTb2xkIDE1IEZvb2QgdG8gJHttLm5hbWV9IGZvciArMzUgR29sZCFgLFxuICAgICAgICAgIGV4ZWN1dGU6ICgpID0+IHtcbiAgICAgICAgICAgIHAuZm9vZCAtPSAxNTtcbiAgICAgICAgICAgIHAuZ29sZCArPSAzNTtcbiAgICAgICAgICB9LFxuICAgICAgICB9O1xuICAgICAgfVxuICAgICAgcmV0dXJuIHtcbiAgICAgICAgcHJvbXB0OiAnU2hpcHdyaWdodCBBaWQgKCsxNSBTdXBwbGllcywgKzE1IEh1bGwsICsyMCBHb2xkKScsXG4gICAgICAgIGZsb2F0TGFiZWw6ICcrMTUgU3VwcGxpZXMsICsyMCBHb2xkJyxcbiAgICAgICAgYWxlcnRUZXh0OiBgJHttLm5hbWV9IHBhdGNoZWQgeW91ciBodWxsOiArMTUgU3VwcGxpZXMsICsxNSBIdWxsLCArMjAgR29sZCFgLFxuICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgcC5zdXBwbGllcyArPSAxNTtcbiAgICAgICAgICBwLmhwID0gTWF0aC5taW4ocC5tYXhIcCwgcC5ocCArIDE1KTtcbiAgICAgICAgICBwLmdvbGQgKz0gMjA7XG4gICAgICAgIH0sXG4gICAgICB9O1xuICAgIH1cblxuICAgIGlmIChtLm9mZmVyVHlwZSA9PT0gJ3J1bV9jYXJnbycpIHtcbiAgICAgIGlmIChwLmdvbGQgPj0gMzApIHtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICBwcm9tcHQ6ICdCdXkgKzEyIFJ1bSAmICsxNSUgTW9vZCAoMzAgR29sZCknLFxuICAgICAgICAgIGZsb2F0TGFiZWw6ICcrMTIgUnVtLCArMTUlIE1vb2QnLFxuICAgICAgICAgIGFsZXJ0VGV4dDogYFRyYWRlZCB3aXRoICR7bS5uYW1lfTogLTMwIEdvbGQgZm9yICsxMiBSdW0gJiArMTUlIE1vb2QhYCxcbiAgICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgICBwLmdvbGQgLT0gMzA7XG4gICAgICAgICAgICBwLmRyaW5rcyArPSAxMjtcbiAgICAgICAgICAgIHAuc2F0aXNmYWN0aW9uID0gY2xhbXAocC5zYXRpc2ZhY3Rpb24gKyAxNSwgMCwgMTAwKTtcbiAgICAgICAgICB9LFxuICAgICAgICB9O1xuICAgICAgfVxuICAgICAgaWYgKHAuZm9vZCA+PSAxNSkge1xuICAgICAgICByZXR1cm4ge1xuICAgICAgICAgIHByb21wdDogJ1NlbGwgMTUgRm9vZCBmb3IgKzM1IEdvbGQnLFxuICAgICAgICAgIGZsb2F0TGFiZWw6ICcrMzUgR29sZCcsXG4gICAgICAgICAgYWxlcnRUZXh0OiBgU29sZCAxNSBGb29kIHRvICR7bS5uYW1lfSBmb3IgKzM1IEdvbGQhYCxcbiAgICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgICBwLmZvb2QgLT0gMTU7XG4gICAgICAgICAgICBwLmdvbGQgKz0gMzU7XG4gICAgICAgICAgfSxcbiAgICAgICAgfTtcbiAgICAgIH1cbiAgICAgIHJldHVybiB7XG4gICAgICAgIHByb21wdDogJ01lcmNoYW50IENoZWVyICgrNiBSdW0sICsxMCUgTW9vZCwgKzE1IEdvbGQpJyxcbiAgICAgICAgZmxvYXRMYWJlbDogJys2IFJ1bSwgKzE1IEdvbGQnLFxuICAgICAgICBhbGVydFRleHQ6IGAke20ubmFtZX0gZ2lmdGVkIHNtYWxsIGNhc2tzOiArNiBSdW0sICsxMCUgTW9vZCwgKzE1IEdvbGQhYCxcbiAgICAgICAgZXhlY3V0ZTogKCkgPT4ge1xuICAgICAgICAgIHAuZHJpbmtzICs9IDY7XG4gICAgICAgICAgcC5zYXRpc2ZhY3Rpb24gPSBjbGFtcChwLnNhdGlzZmFjdGlvbiArIDEwLCAwLCAxMDApO1xuICAgICAgICAgIHAuZ29sZCArPSAxNTtcbiAgICAgICAgfSxcbiAgICAgIH07XG4gICAgfVxuXG4gICAgLy8gZ29sZF9idXllcjogYnV5cyB3aGljaGV2ZXIgc3VycGx1cyByZXNvdXJjZSB0aGUgY2FwdGFpbiBoYXMgbW9zdCBvZlxuICAgIGNvbnN0IG1heFJlcyA9IE1hdGgubWF4KHAuZm9vZCwgcC5kcmlua3MsIHAuc3VwcGxpZXMpO1xuICAgIGlmIChtYXhSZXMgPj0gMTUpIHtcbiAgICAgIGlmIChwLmZvb2QgPj0gcC5kcmlua3MgJiYgcC5mb29kID49IHAuc3VwcGxpZXMpIHtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICBwcm9tcHQ6ICdTZWxsIDE1IEZvb2QgZm9yICs0NSBHb2xkJyxcbiAgICAgICAgICBmbG9hdExhYmVsOiAnKzQ1IEdvbGQnLFxuICAgICAgICAgIGFsZXJ0VGV4dDogYFNvbGQgMTUgRm9vZCB0byAke20ubmFtZX0gZm9yICs0NSBHb2xkICYgKzglIE1vb2QhYCxcbiAgICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgICBwLmZvb2QgLT0gMTU7XG4gICAgICAgICAgICBwLmdvbGQgKz0gNDU7XG4gICAgICAgICAgICBwLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHAuc2F0aXNmYWN0aW9uICsgOCwgMCwgMTAwKTtcbiAgICAgICAgICB9LFxuICAgICAgICB9O1xuICAgICAgfVxuICAgICAgaWYgKHAuZHJpbmtzID49IHAuc3VwcGxpZXMpIHtcbiAgICAgICAgcmV0dXJuIHtcbiAgICAgICAgICBwcm9tcHQ6ICdTZWxsIDE1IFJ1bSBmb3IgKzQ1IEdvbGQnLFxuICAgICAgICAgIGZsb2F0TGFiZWw6ICcrNDUgR29sZCcsXG4gICAgICAgICAgYWxlcnRUZXh0OiBgU29sZCAxNSBSdW0gdG8gJHttLm5hbWV9IGZvciArNDUgR29sZCAmICs4JSBNb29kIWAsXG4gICAgICAgICAgZXhlY3V0ZTogKCkgPT4ge1xuICAgICAgICAgICAgcC5kcmlua3MgLT0gMTU7XG4gICAgICAgICAgICBwLmdvbGQgKz0gNDU7XG4gICAgICAgICAgICBwLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHAuc2F0aXNmYWN0aW9uICsgOCwgMCwgMTAwKTtcbiAgICAgICAgICB9LFxuICAgICAgICB9O1xuICAgICAgfVxuICAgICAgcmV0dXJuIHtcbiAgICAgICAgcHJvbXB0OiAnU2VsbCAxNSBTdXBwbGllcyBmb3IgKzQ1IEdvbGQnLFxuICAgICAgICBmbG9hdExhYmVsOiAnKzQ1IEdvbGQnLFxuICAgICAgICBhbGVydFRleHQ6IGBTb2xkIDE1IFN1cHBsaWVzIHRvICR7bS5uYW1lfSBmb3IgKzQ1IEdvbGQgJiArOCUgTW9vZCFgLFxuICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgcC5zdXBwbGllcyAtPSAxNTtcbiAgICAgICAgICBwLmdvbGQgKz0gNDU7XG4gICAgICAgICAgcC5zYXRpc2ZhY3Rpb24gPSBjbGFtcChwLnNhdGlzZmFjdGlvbiArIDgsIDAsIDEwMCk7XG4gICAgICAgIH0sXG4gICAgICB9O1xuICAgIH1cblxuICAgIHJldHVybiB7XG4gICAgICBwcm9tcHQ6ICdUcmFkZSBDaGFydGVyICgrNSBGb29kLCArNCBSdW0sICsyMCBHb2xkKScsXG4gICAgICBmbG9hdExhYmVsOiAnKzIwIEdvbGQsICs1IEZvb2QnLFxuICAgICAgYWxlcnRUZXh0OiBgU2lnbmVkIHRyYWRlIGNoYXJ0ZXIgd2l0aCAke20ubmFtZX06ICs1IEZvb2QsICs0IFJ1bSwgKzIwIEdvbGQhYCxcbiAgICAgIGV4ZWN1dGU6ICgpID0+IHtcbiAgICAgICAgcC5mb29kICs9IDU7XG4gICAgICAgIHAuZHJpbmtzICs9IDQ7XG4gICAgICAgIHAuZ29sZCArPSAyMDtcbiAgICAgIH0sXG4gICAgfTtcbiAgfVxuXG4gIHByaXZhdGUgZGVzY3JpYmVSaXZhbFRyYWRlKFxuICAgIGluaXRpYXRvcjogUGxheWVyU3RhdGUsXG4gICAgcGFydG5lcjogUGxheWVyU3RhdGUsXG4gICk6IHtcbiAgICBwcm9tcHQ6IHN0cmluZztcbiAgICBpbml0RmxvYXQ6IHN0cmluZztcbiAgICBwYXJ0bmVyRmxvYXQ6IHN0cmluZztcbiAgICBpbml0QWxlcnQ6IHN0cmluZztcbiAgICBwYXJ0bmVyQWxlcnQ6IHN0cmluZztcbiAgICBleGVjdXRlOiAoKSA9PiB2b2lkO1xuICB9IHtcbiAgICBpZiAoaW5pdGlhdG9yLmZvb2QgPj0gMTIgJiYgcGFydG5lci5kcmlua3MgPj0gMTAgJiYgaW5pdGlhdG9yLmZvb2QgPj0gcGFydG5lci5mb29kICsgNikge1xuICAgICAgcmV0dXJuIHtcbiAgICAgICAgcHJvbXB0OiAnVHJhZGUgKDEwIEZvb2QgPC0+IDEwIFJ1bSwgKzIwIEdvbGQpJyxcbiAgICAgICAgaW5pdEZsb2F0OiAnKzEwIFJ1bSwgKzIwIEdvbGQnLFxuICAgICAgICBwYXJ0bmVyRmxvYXQ6ICcrMTAgRm9vZCwgKzIwIEdvbGQnLFxuICAgICAgICBpbml0QWxlcnQ6IGBQZWFjZWZ1bCB0cmFkZSB3aXRoICR7cGFydG5lci5uYW1lfSEgU3dhcHBlZCAxMCBGb29kIGZvciAxMCBSdW0gKCsyMCBHb2xkLCArMTIlIE1vb2QpYCxcbiAgICAgICAgcGFydG5lckFsZXJ0OiBgUGVhY2VmdWwgdHJhZGUgd2l0aCAke2luaXRpYXRvci5uYW1lfSEgU3dhcHBlZCAxMCBSdW0gZm9yIDEwIEZvb2QgKCsyMCBHb2xkLCArMTIlIE1vb2QpYCxcbiAgICAgICAgZXhlY3V0ZTogKCkgPT4ge1xuICAgICAgICAgIGluaXRpYXRvci5mb29kIC09IDEwO1xuICAgICAgICAgIHBhcnRuZXIuZm9vZCArPSAxMDtcbiAgICAgICAgICBwYXJ0bmVyLmRyaW5rcyAtPSAxMDtcbiAgICAgICAgICBpbml0aWF0b3IuZHJpbmtzICs9IDEwO1xuICAgICAgICAgIGluaXRpYXRvci5nb2xkICs9IDIwO1xuICAgICAgICAgIHBhcnRuZXIuZ29sZCArPSAyMDtcbiAgICAgICAgICBpbml0aWF0b3Iuc3VwcGxpZXMgKz0gMTA7XG4gICAgICAgICAgcGFydG5lci5zdXBwbGllcyArPSAxMDtcbiAgICAgICAgICBpbml0aWF0b3Iuc2F0aXNmYWN0aW9uID0gY2xhbXAoaW5pdGlhdG9yLnNhdGlzZmFjdGlvbiArIDEyLCAwLCAxMDApO1xuICAgICAgICAgIHBhcnRuZXIuc2F0aXNmYWN0aW9uID0gY2xhbXAocGFydG5lci5zYXRpc2ZhY3Rpb24gKyAxMiwgMCwgMTAwKTtcbiAgICAgICAgfSxcbiAgICAgIH07XG4gICAgfVxuXG4gICAgaWYgKGluaXRpYXRvci5kcmlua3MgPj0gMTAgJiYgcGFydG5lci5mb29kID49IDEyICYmIGluaXRpYXRvci5kcmlua3MgPj0gcGFydG5lci5kcmlua3MgKyA2KSB7XG4gICAgICByZXR1cm4ge1xuICAgICAgICBwcm9tcHQ6ICdUcmFkZSAoMTAgUnVtIDwtPiAxMCBGb29kLCArMjAgR29sZCknLFxuICAgICAgICBpbml0RmxvYXQ6ICcrMTAgRm9vZCwgKzIwIEdvbGQnLFxuICAgICAgICBwYXJ0bmVyRmxvYXQ6ICcrMTAgUnVtLCArMjAgR29sZCcsXG4gICAgICAgIGluaXRBbGVydDogYFBlYWNlZnVsIHRyYWRlIHdpdGggJHtwYXJ0bmVyLm5hbWV9ISBTd2FwcGVkIDEwIFJ1bSBmb3IgMTAgRm9vZCAoKzIwIEdvbGQsICsxMiUgTW9vZClgLFxuICAgICAgICBwYXJ0bmVyQWxlcnQ6IGBQZWFjZWZ1bCB0cmFkZSB3aXRoICR7aW5pdGlhdG9yLm5hbWV9ISBTd2FwcGVkIDEwIEZvb2QgZm9yIDEwIFJ1bSAoKzIwIEdvbGQsICsxMiUgTW9vZClgLFxuICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgaW5pdGlhdG9yLmRyaW5rcyAtPSAxMDtcbiAgICAgICAgICBwYXJ0bmVyLmRyaW5rcyArPSAxMDtcbiAgICAgICAgICBwYXJ0bmVyLmZvb2QgLT0gMTA7XG4gICAgICAgICAgaW5pdGlhdG9yLmZvb2QgKz0gMTA7XG4gICAgICAgICAgaW5pdGlhdG9yLmdvbGQgKz0gMjA7XG4gICAgICAgICAgcGFydG5lci5nb2xkICs9IDIwO1xuICAgICAgICAgIGluaXRpYXRvci5zdXBwbGllcyArPSAxMDtcbiAgICAgICAgICBwYXJ0bmVyLnN1cHBsaWVzICs9IDEwO1xuICAgICAgICAgIGluaXRpYXRvci5zYXRpc2ZhY3Rpb24gPSBjbGFtcChpbml0aWF0b3Iuc2F0aXNmYWN0aW9uICsgMTIsIDAsIDEwMCk7XG4gICAgICAgICAgcGFydG5lci5zYXRpc2ZhY3Rpb24gPSBjbGFtcChwYXJ0bmVyLnNhdGlzZmFjdGlvbiArIDEyLCAwLCAxMDApO1xuICAgICAgICB9LFxuICAgICAgfTtcbiAgICB9XG5cbiAgICBpZiAoaW5pdGlhdG9yLnN1cHBsaWVzID49IDE1ICYmIHBhcnRuZXIuZ29sZCA+PSAzMCAmJiBpbml0aWF0b3Iuc3VwcGxpZXMgPj0gcGFydG5lci5zdXBwbGllcyArIDgpIHtcbiAgICAgIHJldHVybiB7XG4gICAgICAgIHByb21wdDogJ1RyYWRlICgxMiBTdXBwbGllcyA8LT4gMzAgR29sZCwgKzggRm9vZCknLFxuICAgICAgICBpbml0RmxvYXQ6ICcrMzAgR29sZCwgKzggRm9vZCcsXG4gICAgICAgIHBhcnRuZXJGbG9hdDogJysxMiBTdXBwbGllcywgKzggRm9vZCcsXG4gICAgICAgIGluaXRBbGVydDogYFBlYWNlZnVsIHRyYWRlIHdpdGggJHtwYXJ0bmVyLm5hbWV9ISBTb2xkIDEyIFN1cHBsaWVzIGZvciArMzAgR29sZCAoKzggRm9vZCwgKzEyJSBNb29kKWAsXG4gICAgICAgIHBhcnRuZXJBbGVydDogYFBlYWNlZnVsIHRyYWRlIHdpdGggJHtpbml0aWF0b3IubmFtZX0hIEJvdWdodCAxMiBTdXBwbGllcyBmb3IgMzAgR29sZCAoKzggRm9vZCwgKzEyJSBNb29kKWAsXG4gICAgICAgIGV4ZWN1dGU6ICgpID0+IHtcbiAgICAgICAgICBpbml0aWF0b3Iuc3VwcGxpZXMgLT0gMTI7XG4gICAgICAgICAgcGFydG5lci5zdXBwbGllcyArPSAxMjtcbiAgICAgICAgICBwYXJ0bmVyLmdvbGQgLT0gMzA7XG4gICAgICAgICAgaW5pdGlhdG9yLmdvbGQgKz0gMzA7XG4gICAgICAgICAgaW5pdGlhdG9yLmZvb2QgKz0gODtcbiAgICAgICAgICBwYXJ0bmVyLmZvb2QgKz0gODtcbiAgICAgICAgICBpbml0aWF0b3Iuc2F0aXNmYWN0aW9uID0gY2xhbXAoaW5pdGlhdG9yLnNhdGlzZmFjdGlvbiArIDEyLCAwLCAxMDApO1xuICAgICAgICAgIHBhcnRuZXIuc2F0aXNmYWN0aW9uID0gY2xhbXAocGFydG5lci5zYXRpc2ZhY3Rpb24gKyAxMiwgMCwgMTAwKTtcbiAgICAgICAgfSxcbiAgICAgIH07XG4gICAgfVxuXG4gICAgaWYgKHBhcnRuZXIuc3VwcGxpZXMgPj0gMTUgJiYgaW5pdGlhdG9yLmdvbGQgPj0gMzAgJiYgcGFydG5lci5zdXBwbGllcyA+PSBpbml0aWF0b3Iuc3VwcGxpZXMgKyA4KSB7XG4gICAgICByZXR1cm4ge1xuICAgICAgICBwcm9tcHQ6ICdUcmFkZSAoMzAgR29sZCA8LT4gMTIgU3VwcGxpZXMsICs4IEZvb2QpJyxcbiAgICAgICAgaW5pdEZsb2F0OiAnKzEyIFN1cHBsaWVzLCArOCBGb29kJyxcbiAgICAgICAgcGFydG5lckZsb2F0OiAnKzMwIEdvbGQsICs4IEZvb2QnLFxuICAgICAgICBpbml0QWxlcnQ6IGBQZWFjZWZ1bCB0cmFkZSB3aXRoICR7cGFydG5lci5uYW1lfSEgQm91Z2h0IDEyIFN1cHBsaWVzIGZvciAzMCBHb2xkICgrOCBGb29kLCArMTIlIE1vb2QpYCxcbiAgICAgICAgcGFydG5lckFsZXJ0OiBgUGVhY2VmdWwgdHJhZGUgd2l0aCAke2luaXRpYXRvci5uYW1lfSEgU29sZCAxMiBTdXBwbGllcyBmb3IgKzMwIEdvbGQgKCs4IEZvb2QsICsxMiUgTW9vZClgLFxuICAgICAgICBleGVjdXRlOiAoKSA9PiB7XG4gICAgICAgICAgaW5pdGlhdG9yLmdvbGQgLT0gMzA7XG4gICAgICAgICAgcGFydG5lci5nb2xkICs9IDMwO1xuICAgICAgICAgIHBhcnRuZXIuc3VwcGxpZXMgLT0gMTI7XG4gICAgICAgICAgaW5pdGlhdG9yLnN1cHBsaWVzICs9IDEyO1xuICAgICAgICAgIGluaXRpYXRvci5mb29kICs9IDg7XG4gICAgICAgICAgcGFydG5lci5mb29kICs9IDg7XG4gICAgICAgICAgaW5pdGlhdG9yLnNhdGlzZmFjdGlvbiA9IGNsYW1wKGluaXRpYXRvci5zYXRpc2ZhY3Rpb24gKyAxMiwgMCwgMTAwKTtcbiAgICAgICAgICBwYXJ0bmVyLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHBhcnRuZXIuc2F0aXNmYWN0aW9uICsgMTIsIDAsIDEwMCk7XG4gICAgICAgIH0sXG4gICAgICB9O1xuICAgIH1cblxuICAgIHJldHVybiB7XG4gICAgICBwcm9tcHQ6ICdQZWFjZWZ1bCBUcmFkZSBQYWN0ICgrMjUgR29sZCwgKzE1IFN1cHBsaWVzKScsXG4gICAgICBpbml0RmxvYXQ6ICcrMjUgR29sZCwgKzE1IFN1cHBsaWVzJyxcbiAgICAgIHBhcnRuZXJGbG9hdDogJysyNSBHb2xkLCArMTUgU3VwcGxpZXMnLFxuICAgICAgaW5pdEFsZXJ0OiBgUGVhY2VmdWwgVHJhZGUgUGFjdCB3aXRoICR7cGFydG5lci5uYW1lfSEgKzI1IEdvbGQsICsxNSBTdXBwbGllcywgKzEyJSBNb29kYCxcbiAgICAgIHBhcnRuZXJBbGVydDogYFBlYWNlZnVsIFRyYWRlIFBhY3Qgd2l0aCAke2luaXRpYXRvci5uYW1lfSEgKzI1IEdvbGQsICsxNSBTdXBwbGllcywgKzEyJSBNb29kYCxcbiAgICAgIGV4ZWN1dGU6ICgpID0+IHtcbiAgICAgICAgaW5pdGlhdG9yLmdvbGQgKz0gMjU7XG4gICAgICAgIHBhcnRuZXIuZ29sZCArPSAyNTtcbiAgICAgICAgaW5pdGlhdG9yLnN1cHBsaWVzICs9IDE1O1xuICAgICAgICBwYXJ0bmVyLnN1cHBsaWVzICs9IDE1O1xuICAgICAgICBpbml0aWF0b3Iuc2F0aXNmYWN0aW9uID0gY2xhbXAoaW5pdGlhdG9yLnNhdGlzZmFjdGlvbiArIDEyLCAwLCAxMDApO1xuICAgICAgICBwYXJ0bmVyLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHBhcnRuZXIuc2F0aXNmYWN0aW9uICsgMTIsIDAsIDEwMCk7XG4gICAgICB9LFxuICAgIH07XG4gIH1cblxuICBwdWJsaWMgdHJpZ2dlclNlY29uZGFyeShwbGF5ZXJJZDogMCB8IDEpOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuICAgIGlmIChwbGF5ZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm47XG4gICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twbGF5ZXJJZF07XG4gICAgY29uc3QgdGNLZXkgPSBwbGF5ZXJJZCA9PT0gMCA/ICdUJyA6ICdQJztcblxuICAgIC8vIDEuIFdpdGhkcmF3IGZyb20gYWN0aXZlIHJhaWQgYXQgYW55IHRpbWUhXG4gICAgaWYgKHAuYWN0aXZlUmFpZElzbGFuZElkICE9PSBudWxsKSB7XG4gICAgICBjb25zdCBpc2wgPSB0aGlzLmlzbGFuZHNbcC5hY3RpdmVSYWlkSXNsYW5kSWRdO1xuICAgICAgaWYgKGlzbCAmJiBpc2wudW5kZXJSYWlkQnkgPT09IHBsYXllcklkKSB7XG4gICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgIGlzbC5yYWlkUHJvZ3Jlc3MgPSAwO1xuICAgICAgfVxuICAgICAgcC5hY3RpdmVSYWlkSXNsYW5kSWQgPSBudWxsO1xuICAgICAgLy8gUHVzaCBzaGlwIHNsaWdodGx5IGF3YXkgZnJvbSBkb2NrXG4gICAgICBwLnggKz0gTWF0aC5jb3MoaXNsLmRvY2tBbmdsZSkgKiA1LjA7XG4gICAgICBwLnogKz0gTWF0aC5zaW4oaXNsLmRvY2tBbmdsZSkgKiA1LjA7XG4gICAgICB0aGlzLnNldEFsZXJ0KHAsICdTdWNjZXNzZnVsbHkgcmV0cmVhdGVkIGZyb20gdGhlIHJhaWQhJywgJ2luZm8nLCAyLjYpO1xuICAgICAgaWYgKGlzbCAmJiAoaXNsLm93bmVyID09PSAwIHx8IGlzbC5vd25lciA9PT0gMSkgJiYgaXNsLm93bmVyICE9PSBwbGF5ZXJJZCkge1xuICAgICAgICB0aGlzLnNldEFsZXJ0KHRoaXMucGxheWVyc1tpc2wub3duZXJdLCBgUmFpZGVycyByZXRyZWF0ZWQgZnJvbSAke2lzbC5uYW1lfSFgLCAnaW5mbycsIDIuNik7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gMi4gU3BlZWQgVXBncmFkZSBhdCBmcmllbmRseSBpc2xhbmQgZG9ja1xuICAgIGNvbnN0IGRvY2sgPSB0aGlzLm5lYXJlc3REb2NrKHApO1xuICAgIGlmIChkb2NrICYmIGRvY2sub3duZXIgPT09IHBsYXllcklkKSB7XG4gICAgICBpZiAocC5zcGVlZExldmVsID49IDQpIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCAnU2hpcCBzcGVlZCBpcyBhbHJlYWR5IGF0IG1heCBsZXZlbCAoTHYuNCkhJywgJ2luZm8nLCAyLjIpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBjb25zdCBjb3N0ID0gVVBHUkFERV9CQVNFX0NPU1QgKiBwLnNwZWVkTGV2ZWw7XG4gICAgICBpZiAocC5zdXBwbGllcyA8IGNvc3QpIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCBgU3BlZWQgdXBncmFkZSByZXF1aXJlcyAke2Nvc3R9IFN1cHBsaWVzIWAsICdkYW5nZXInLCAyLjQpO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBwLnN1cHBsaWVzIC09IGNvc3Q7XG4gICAgICBwLnNwZWVkTGV2ZWwgKz0gMTtcbiAgICAgIHAubWF4SHAgKz0gMTU7XG4gICAgICBwLmhwID0gTWF0aC5taW4ocC5tYXhIcCwgcC5ocCArIDIwKTtcbiAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY29pbicsIHg6IHAueCwgejogcC56LCBwbGF5ZXJJZCB9KTtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFNoaXAgc3BlZWQgdXBncmFkZWQgdG8gTGV2ZWwgJHtwLnNwZWVkTGV2ZWx9IWAsICdpbmZvJywgMi44KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBIZWxwZnVsIGhpbnQgaWYgbmVhciBhIHRyYWRlIHBhcnRuZXJcbiAgICBjb25zdCBtZXJjaGFudCA9IHRoaXMubmVhcmVzdE1lcmNoYW50KHApO1xuICAgIGNvbnN0IHJpdmFsID0gdGhpcy5wbGF5ZXJzW3BsYXllcklkID09PSAwID8gMSA6IDBdO1xuICAgIGNvbnN0IG5lYXJBSSA9IHRoaXMubmVhcmVzdEFJKHAueCwgcC56LCBUUkFERV9SQU5HRSk7XG4gICAgaWYgKFxuICAgICAgbWVyY2hhbnQgfHxcbiAgICAgIG5lYXJBSSB8fFxuICAgICAgKHRoaXMucGxheWVyQ291bnQgPT09IDIgJiYgZGlzdDJEKHAueCwgcC56LCByaXZhbC54LCByaXZhbC56KSA8PSBUUkFERV9SQU5HRSlcbiAgICApIHtcbiAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFByZXNzIFske3RjS2V5fV0gdG8gdHJhZGUgcGVhY2VmdWxseSFgLCAnaW5mbycsIDIuMCk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgdGhpcy5zZXRBbGVydChwLCBgRG9jayBhdCBhIGZyaWVuZGx5IGlzbGFuZCB0byB1cGdyYWRlIHNwZWVkLCBvciBwcmVzcyBbJHt0Y0tleX1dIHRvIHRyYWRlL2NvbGxlY3QuYCwgJ2luZm8nLCAyLjIpO1xuICB9XG5cbiAgcHJpdmF0ZSBmaXJlQnJvYWRzaWRlQXRUYXJnZXQocDogUGxheWVyU3RhdGUsIHR4OiBudW1iZXIsIHR6OiBudW1iZXIsIG9uSGl0OiAoKSA9PiB2b2lkKTogdm9pZCB7XG4gICAgcC5jYW5ub25Db29sZG93biA9IFBMQVlFUl9DQU5OT05fQ09PTERPV047XG4gICAgcC5jYW5ub25Db29sZG93bk1heCA9IFBMQVlFUl9DQU5OT05fQ09PTERPV047XG4gICAgcC5lbmVyZ3kgPSBjbGFtcChwLmVuZXJneSAtIDMuNSwgMCwgMTAwKTtcbiAgICBwLnNoYWtlID0gTWF0aC5tYXgocC5zaGFrZSwgMC40NSk7XG4gICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub24nLCB4OiBwLngsIHo6IHAueiwgdHgsIHR6LCBwbGF5ZXJJZDogcC5pZCB9KTtcbiAgICBvbkhpdCgpO1xuICB9XG5cbiAgcHJpdmF0ZSByZXNvbHZlQm9hcmRpbmcoYXR0YWNrZXI6IFBsYXllclN0YXRlLCBkZWZlbmRlcjogUGxheWVyU3RhdGUpOiB2b2lkIHtcbiAgICBhdHRhY2tlci5ib2FyZGluZ0Nvb2xkb3duID0gU0hJUF9CT0FSRElOR19DT09MRE9XTjtcbiAgICBkZWZlbmRlci5ib2FyZGluZ0Nvb2xkb3duID0gU0hJUF9CT0FSRElOR19DT09MRE9XTjtcblxuICAgIGNvbnN0IGF0a1Bvd2VyID0gdGhpcy5nZXRQbGF5ZXJDb21iYXRQb3dlcihhdHRhY2tlcik7XG4gICAgY29uc3QgZGVmUG93ZXIgPSB0aGlzLmdldFBsYXllckNvbWJhdFBvd2VyKGRlZmVuZGVyKTtcblxuICAgIGF0dGFja2VyLmVuZXJneSA9IGNsYW1wKGF0dGFja2VyLmVuZXJneSAtIDEwLCAwLCAxMDApO1xuICAgIGRlZmVuZGVyLmVuZXJneSA9IGNsYW1wKGRlZmVuZGVyLmVuZXJneSAtIDgsIDAsIDEwMCk7XG4gICAgYXR0YWNrZXIuc2hha2UgPSAwLjg1O1xuICAgIGRlZmVuZGVyLnNoYWtlID0gMC44NTtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2JyYXdsJywgeDogKGF0dGFja2VyLnggKyBkZWZlbmRlci54KSAqIDAuNSwgejogKGF0dGFja2VyLnogKyBkZWZlbmRlci56KSAqIDAuNSB9KTtcblxuICAgIGlmIChhdGtQb3dlciA+PSBkZWZQb3dlcikge1xuICAgICAgY29uc3QgY2FwdHVyZWQgPSBNYXRoLm1pbig0LCBNYXRoLm1heCgxLCBNYXRoLmNlaWwoZGVmZW5kZXIuY3JldyAqIDAuMykpKTtcbiAgICAgIGRlZmVuZGVyLmNyZXcgPSBNYXRoLm1heCgwLCBkZWZlbmRlci5jcmV3IC0gY2FwdHVyZWQpO1xuICAgICAgYXR0YWNrZXIuY3JldyArPSBjYXB0dXJlZDtcbiAgICAgIGF0dGFja2VyLnByaXNvbmVyc0NhcHR1cmVkICs9IGNhcHR1cmVkO1xuICAgICAgY29uc3QgbG9vdEZvb2QgPSBNYXRoLm1pbigxMiwgTWF0aC5mbG9vcihkZWZlbmRlci5mb29kICogMC4zNSkpO1xuICAgICAgY29uc3QgbG9vdERyaW5rcyA9IE1hdGgubWluKDEwLCBNYXRoLmZsb29yKGRlZmVuZGVyLmRyaW5rcyAqIDAuMzUpKTtcbiAgICAgIGRlZmVuZGVyLmZvb2QgLT0gbG9vdEZvb2Q7XG4gICAgICBkZWZlbmRlci5kcmlua3MgLT0gbG9vdERyaW5rcztcbiAgICAgIGF0dGFja2VyLmZvb2QgKz0gbG9vdEZvb2Q7XG4gICAgICBhdHRhY2tlci5kcmlua3MgKz0gbG9vdERyaW5rcztcblxuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogYXR0YWNrZXIueCwgejogYXR0YWNrZXIueiwgcGxheWVySWQ6IGF0dGFja2VyLmlkIH0pO1xuICAgICAgdGhpcy5zZXRBbGVydChhdHRhY2tlciwgYEJvYXJkaW5nIHZpY3RvcnkhICske2NhcHR1cmVkfSBwcmlzb25lcnMgcmVjcnVpdGVkLCArJHtsb290Rm9vZH0gRm9vZCFgLCAnaW5mbycsIDMuMik7XG4gICAgICB0aGlzLnNldEFsZXJ0KGRlZmVuZGVyLCBgTG9zdCBib2FyZGluZyBhY3Rpb24hIC0ke2NhcHR1cmVkfSBjcmV3IGNhcHR1cmVkIWAsICdkYW5nZXInLCAzLjIpO1xuXG4gICAgICBpZiAoZGVmZW5kZXIuY3JldyA8PSAwKSB7XG4gICAgICAgIHRoaXMuaGFuZGxlVG90YWxDcmV3TG9zcyhkZWZlbmRlcik7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IGNhcHR1cmVkID0gTWF0aC5taW4oNCwgTWF0aC5tYXgoMSwgTWF0aC5jZWlsKGF0dGFja2VyLmNyZXcgKiAwLjMpKSk7XG4gICAgICBhdHRhY2tlci5jcmV3ID0gTWF0aC5tYXgoMCwgYXR0YWNrZXIuY3JldyAtIGNhcHR1cmVkKTtcbiAgICAgIGRlZmVuZGVyLmNyZXcgKz0gY2FwdHVyZWQ7XG4gICAgICBkZWZlbmRlci5wcmlzb25lcnNDYXB0dXJlZCArPSBjYXB0dXJlZDtcbiAgICAgIGNvbnN0IGxvb3RGb29kID0gTWF0aC5taW4oMTAsIE1hdGguZmxvb3IoYXR0YWNrZXIuZm9vZCAqIDAuMjUpKTtcbiAgICAgIGF0dGFja2VyLmZvb2QgLT0gbG9vdEZvb2Q7XG4gICAgICBkZWZlbmRlci5mb29kICs9IGxvb3RGb29kO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogZGVmZW5kZXIueCwgejogZGVmZW5kZXIueiwgcGxheWVySWQ6IGRlZmVuZGVyLmlkIH0pO1xuICAgICAgdGhpcy5zZXRBbGVydChkZWZlbmRlciwgYFJlcGVsbGVkIGJvYXJkaW5nIGFjdGlvbiEgKyR7Y2FwdHVyZWR9IHByaXNvbmVycyByZWNydWl0ZWQhYCwgJ2luZm8nLCAzLjIpO1xuICAgICAgdGhpcy5zZXRBbGVydChhdHRhY2tlciwgYEJvYXJkaW5nIGZhaWxlZCEgLSR7Y2FwdHVyZWR9IGNyZXcgY2FwdHVyZWQhYCwgJ2RhbmdlcicsIDMuMik7XG4gICAgICBpZiAoYXR0YWNrZXIuY3JldyA8PSAwKSB7XG4gICAgICAgIHRoaXMuaGFuZGxlVG90YWxDcmV3TG9zcyhhdHRhY2tlcik7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNwYXduU2lua2luZ1NoaXAob3duZXJJZDogT3duZXJJZCwgeDogbnVtYmVyLCB6OiBudW1iZXIsIHlhdzogbnVtYmVyLCBzY2FsZSA9IDEuMyk6IHZvaWQge1xuICAgIHRoaXMuc2lua2luZ1NoaXBzLnB1c2goe1xuICAgICAgaWQ6IHRoaXMubmV4dFNpbmtJZCsrLFxuICAgICAgb3duZXJJZCxcbiAgICAgIHgsXG4gICAgICB6LFxuICAgICAgeWF3LFxuICAgICAgZWxhcHNlZDogMCxcbiAgICAgIGR1cmF0aW9uOiBTSU5LX0FOSU1fRFVSQVRJT04sXG4gICAgICByb2xsRGlyOiB0aGlzLm5leHRTaW5rSWQgJSAyID09PSAwID8gMSA6IC0xLFxuICAgICAgc2NhbGUsXG4gICAgICBzcGxhc2hUaW1lcjogMC4xMixcbiAgICB9KTtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3NwbGFzaCcsIHgsIHogfSk7XG4gIH1cblxuICBwcml2YXRlIGRpc21pc3NPd25lckVzY29ydHMob3duZXJJZDogT3duZXJJZCk6IHZvaWQge1xuICAgIGxldCByZW1vdmVkQW55ID0gZmFsc2U7XG4gICAgZm9yIChsZXQgaSA9IHRoaXMuZXNjb3J0cy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgZXNjID0gdGhpcy5lc2NvcnRzW2ldO1xuICAgICAgaWYgKGVzYy5vd25lcklkID09PSBvd25lcklkKSB7XG4gICAgICAgIHRoaXMuc3Bhd25TaW5raW5nU2hpcChlc2Mub3duZXJJZCwgZXNjLngsIGVzYy56LCBlc2MueWF3LCAxLjA4KTtcbiAgICAgICAgdGhpcy5lc2NvcnRzLnNwbGljZShpLCAxKTtcbiAgICAgICAgcmVtb3ZlZEFueSA9IHRydWU7XG4gICAgICB9XG4gICAgfVxuICAgIGlmIChyZW1vdmVkQW55ICYmIChvd25lcklkID09PSAwIHx8IG93bmVySWQgPT09IDEpKSB7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3NwbGFzaCcsIHg6IHRoaXMucGxheWVyc1tvd25lcklkXS54LCB6OiB0aGlzLnBsYXllcnNbb3duZXJJZF0ueiwgcGxheWVySWQ6IG93bmVySWQgfSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBnZXRDYXB0YWluQ3Jld0NvdW50KG93bmVySWQ6IE93bmVySWQpOiBudW1iZXIge1xuICAgIGlmIChvd25lcklkID09PSAwIHx8IG93bmVySWQgPT09IDEpIHJldHVybiB0aGlzLnBsYXllcnNbb3duZXJJZF0uY3JldztcbiAgICBjb25zdCBhaSA9IHRoaXMuYWlDYXB0YWluc1tvd25lcklkIC0gMl07XG4gICAgcmV0dXJuIGFpID8gYWkuY3JldyA6IDA7XG4gIH1cblxuICBwcml2YXRlIHN0YXJ0UGxheWVyU2lua2luZyhcbiAgICB2aWN0aW06IFBsYXllclN0YXRlLFxuICAgIHJlc3Bhd25YOiBudW1iZXIsXG4gICAgcmVzcGF3blo6IG51bWJlcixcbiAgICBwZW5kaW5nSHA6IG51bWJlcixcbiAgICBwZW5kaW5nQ3JldzogbnVtYmVyLFxuICAgIHJlc2V0U3RhdHM6IGJvb2xlYW4sXG4gICk6IHZvaWQge1xuICAgIGlmICh2aWN0aW0uc2lua2luZykgcmV0dXJuO1xuICAgIHRoaXMuY2xlYXJMb2NrT25UYXJnZXQodmljdGltLmlkKTtcbiAgICB2aWN0aW0ubG9ja2VkVGFyZ2V0T3duZXJJZCA9IG51bGw7XG4gICAgaWYgKHZpY3RpbS5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwpIHtcbiAgICAgIGNvbnN0IHIgPSB0aGlzLmlzbGFuZHNbdmljdGltLmFjdGl2ZVJhaWRJc2xhbmRJZF07XG4gICAgICBpZiAociAmJiByLnVuZGVyUmFpZEJ5ID09PSB2aWN0aW0uaWQpIHtcbiAgICAgICAgci51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgIHIucmFpZFByb2dyZXNzID0gMDtcbiAgICAgIH1cbiAgICAgIHZpY3RpbS5hY3RpdmVSYWlkSXNsYW5kSWQgPSBudWxsO1xuICAgIH1cbiAgICAvLyBEaXNtaXNzL3NpbmsgdmljdGltJ3MgZXNjb3J0IHNoaXAgd2hlbiBtYWluIHNoaXAgZ29lcyBkb3duXG4gICAgdGhpcy5kaXNtaXNzT3duZXJFc2NvcnRzKHZpY3RpbS5pZCk7XG5cbiAgICB2aWN0aW0uc3BlZWQgPSAwO1xuICAgIHZpY3RpbS50dXJuVmVsID0gMDtcbiAgICB2aWN0aW0ucmVwYWlyaW5nID0gZmFsc2U7XG4gICAgdmljdGltLmJyYXdsSW5jYXBhY2l0YXRlZCA9IDA7XG4gICAgdmljdGltLmhwID0gMDtcbiAgICB2aWN0aW0uc2hha2UgPSBNYXRoLm1heCh2aWN0aW0uc2hha2UsIDAuOSk7XG4gICAgdmljdGltLnNpbmtpbmcgPSB7XG4gICAgICBlbGFwc2VkOiAwLFxuICAgICAgZHVyYXRpb246IFNJTktfQU5JTV9EVVJBVElPTixcbiAgICAgIHJvbGxEaXI6IHZpY3RpbS5pZCA9PT0gMCA/IDEgOiAtMSxcbiAgICAgIHNwbGFzaFRpbWVyOiAwLjE0LFxuICAgICAgcmVzcGF3blgsXG4gICAgICByZXNwYXduWixcbiAgICAgIHBlbmRpbmdIcCxcbiAgICAgIHBlbmRpbmdDcmV3LFxuICAgICAgcmVzZXRTdGF0cyxcbiAgICB9O1xuICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnc3BsYXNoJywgeDogdmljdGltLngsIHo6IHZpY3RpbS56LCBwbGF5ZXJJZDogdmljdGltLmlkIH0pO1xuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVTaW5raW5nU2hpcHMoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGZvciAobGV0IGkgPSB0aGlzLnNpbmtpbmdTaGlwcy5sZW5ndGggLSAxOyBpID49IDA7IGktLSkge1xuICAgICAgY29uc3QgcyA9IHRoaXMuc2lua2luZ1NoaXBzW2ldO1xuICAgICAgcy5lbGFwc2VkICs9IGR0O1xuICAgICAgcy5zcGxhc2hUaW1lciAtPSBkdDtcbiAgICAgIGlmIChzLnNwbGFzaFRpbWVyIDw9IDAgJiYgcy5lbGFwc2VkIDwgcy5kdXJhdGlvbiAqIDAuOSkge1xuICAgICAgICBzLnNwbGFzaFRpbWVyID0gMC4yODtcbiAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdzcGxhc2gnLCB4OiBzLngsIHo6IHMueiB9KTtcbiAgICAgIH1cbiAgICAgIGlmIChzLmVsYXBzZWQgPj0gcy5kdXJhdGlvbikge1xuICAgICAgICB0aGlzLnNpbmtpbmdTaGlwcy5zcGxpY2UoaSwgMSk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBoYW5kbGVTaGlwU3Vuayh2aWN0aW06IFBsYXllclN0YXRlLCBhdHRhY2tlcjogUGxheWVyU3RhdGUpOiB2b2lkIHtcbiAgICBpZiAodmljdGltLnNpbmtpbmcpIHJldHVybjtcbiAgICBjb25zdCBjYXB0dXJlZCA9IE1hdGgubWluKDIsIE1hdGgubWF4KDAsIHZpY3RpbS5jcmV3IC0gMikpO1xuICAgIGNvbnN0IHJlbWFpbmluZ0NyZXcgPSBNYXRoLm1heCgyLCB2aWN0aW0uY3JldyAtIGNhcHR1cmVkKTtcbiAgICBhdHRhY2tlci5jcmV3ICs9IGNhcHR1cmVkO1xuICAgIGF0dGFja2VyLnByaXNvbmVyc0NhcHR1cmVkICs9IGNhcHR1cmVkO1xuICAgIGF0dGFja2VyLnN1cHBsaWVzICs9IDIwO1xuICAgIGNvbnN0IHJlc3Bhd24gPSB0aGlzLmZpbmRSZXNwYXduTG9jYXRpb24oXG4gICAgICB2aWN0aW0uaWQsXG4gICAgICB2aWN0aW0ueCxcbiAgICAgIHZpY3RpbS56LFxuICAgICAgUExBWUVSX1NUQVJUX1hbdmljdGltLmlkXSxcbiAgICAgIHZpY3RpbS5pZCA9PT0gMCA/IDQgOiAtNCxcbiAgICApO1xuICAgIHRoaXMuc3RhcnRQbGF5ZXJTaW5raW5nKFxuICAgICAgdmljdGltLFxuICAgICAgcmVzcGF3bi54LFxuICAgICAgcmVzcGF3bi56LFxuICAgICAgTWF0aC5mbG9vcih2aWN0aW0ubWF4SHAgKiAwLjY1KSxcbiAgICAgIHJlbWFpbmluZ0NyZXcsXG4gICAgICBmYWxzZSxcbiAgICApO1xuICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICB2aWN0aW0sXG4gICAgICByZXNwYXduLmlzbGFuZE5hbWVcbiAgICAgICAgPyBgWW91ciBzaGlwIGlzIHNpbmtpbmchIFJlZ3JvdXBpbmcgYXQgJHtyZXNwYXduLmlzbGFuZE5hbWV9Li4uYFxuICAgICAgICA6ICdZb3VyIHNoaXAgaXMgc2lua2luZyEgUmV0dXJuaW5nIHRvIGhvbWUgd2F0ZXJzLi4uJyxcbiAgICAgICdkYW5nZXInLFxuICAgICAgMy41LFxuICAgICk7XG4gICAgdGhpcy5zZXRBbGVydChhdHRhY2tlciwgYFJpdmFsIHNoaXAgc3VuayEgKyR7Y2FwdHVyZWR9IHByaXNvbmVycywgKzIwIFN1cHBsaWVzYCwgJ2luZm8nLCAzLjUpO1xuICB9XG5cbiAgcHJpdmF0ZSBoYW5kbGVUb3RhbENyZXdMb3NzKHZpY3RpbTogUGxheWVyU3RhdGUpOiB2b2lkIHtcbiAgICBpZiAodmljdGltLnNpbmtpbmcpIHJldHVybjtcbiAgICBjb25zdCByZXNwYXduID0gdGhpcy5maW5kUmVzcGF3bkxvY2F0aW9uKFxuICAgICAgdmljdGltLmlkLFxuICAgICAgdmljdGltLngsXG4gICAgICB2aWN0aW0ueixcbiAgICAgIFBMQVlFUl9TVEFSVF9YW3ZpY3RpbS5pZF0sXG4gICAgICB2aWN0aW0uaWQgPT09IDAgPyA2IDogLTYsXG4gICAgKTtcblxuICAgIHRoaXMuc3RhcnRQbGF5ZXJTaW5raW5nKHZpY3RpbSwgcmVzcGF3bi54LCByZXNwYXduLnosIDcwLCA0LCB0cnVlKTtcblxuICAgIGNvbnN0IG90aGVyID0gdGhpcy5wbGF5ZXJzW3ZpY3RpbS5pZCA9PT0gMCA/IDEgOiAwXTtcbiAgICB0aGlzLnNldEFsZXJ0KFxuICAgICAgdmljdGltLFxuICAgICAgcmVzcGF3bi5pc2xhbmROYW1lXG4gICAgICAgID8gYFNoaXAgY3JldyBkZWZlYXRlZCBcdTIwMTQgc2lua2luZyEgUmVncm91cGluZyBhdCAke3Jlc3Bhd24uaXNsYW5kTmFtZX0gd2l0aCBhbiBlbWVyZ2VuY3kgY3Jldy5gXG4gICAgICAgIDogJ1NoaXAgY3JldyBkZWZlYXRlZCBcdTIwMTQgc2lua2luZyEgUmV0dXJuaW5nIHdpdGggYSBzbWFsbCBlbWVyZ2VuY3kgY3Jldy4nLFxuICAgICAgJ2RhbmdlcicsXG4gICAgICA0LjQsXG4gICAgKTtcbiAgICBpZiAodGhpcy5wbGF5ZXJDb3VudCA9PT0gMikge1xuICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgb3RoZXIsXG4gICAgICAgIGAke3ZpY3RpbS5uYW1lfSdzIHNoaXAgaXMgZ29pbmcgZG93biEgVGhlaXIgaXNsYW5kcyByZW1haW4gZGVmZW5kZWQgdW50aWwgcmFpZGVkLmAsXG4gICAgICAgICdpbmZvJyxcbiAgICAgICAgMy44LFxuICAgICAgKTtcbiAgICB9XG4gICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdhbGVydCcsIHg6IHZpY3RpbS54LCB6OiB2aWN0aW0ueiwgcGxheWVySWQ6IHZpY3RpbS5pZCB9KTtcbiAgICB0aGlzLmNoZWNrV2luQ29uZGl0aW9uKCk7XG4gIH1cblxuICBwcml2YXRlIG5lYXJlc3RBSSh4OiBudW1iZXIsIHo6IG51bWJlciwgbWF4UmFuZ2U6IG51bWJlciwgZXhjbHVkZU93bmVySWQgPSAtOTkpOiBBSUNhcHRhaW5TdGF0ZSB8IG51bGwge1xuICAgIGxldCBiZXN0OiBBSUNhcHRhaW5TdGF0ZSB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0RCA9IG1heFJhbmdlO1xuICAgIGZvciAoY29uc3QgYWkgb2YgdGhpcy5haUNhcHRhaW5zKSB7XG4gICAgICBpZiAoYWkucmVzcGF3blRpbWVyID4gMCB8fCBhaS5vd25lcklkID09PSBleGNsdWRlT3duZXJJZCkgY29udGludWU7XG4gICAgICBjb25zdCBkID0gZGlzdDJEKHgsIHosIGFpLngsIGFpLnopO1xuICAgICAgaWYgKGQgPD0gYmVzdEQpIHtcbiAgICAgICAgYmVzdEQgPSBkO1xuICAgICAgICBiZXN0ID0gYWk7XG4gICAgICB9XG4gICAgfVxuICAgIHJldHVybiBiZXN0O1xuICB9XG5cbiAgcHJpdmF0ZSBjYXB0dXJlU2hpcEZvck93bmVyKFxuICAgIGNhcHRvck93bmVySWQ6IE93bmVySWQsXG4gICAgdmljdGltTmFtZTogc3RyaW5nLFxuICAgIHg6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgeWF3OiBudW1iZXIsXG4gICAgY2FwdG9yU3BlZWQ6IG51bWJlcixcbiAgICB3YXZlSGVhdmU6IG51bWJlcixcbiAgICB3YXZlUGl0Y2g6IG51bWJlcixcbiAgICB3YXZlUm9sbDogbnVtYmVyLFxuICAgIGNhcHRvclBsYXllcklkPzogMCB8IDEsXG4gICk6IGJvb2xlYW4ge1xuICAgIC8vIE9ubHkgY2FwdGFpbnMgd2l0aCA+PSBFU0NPUlRfQ1JFV19USFJFU0hPTEQgKDI1KykgY3JldyBjYW4gdGFrZSAxIHJhaWRlZCBzaGlwIGFzIGFuIGVzY29ydFxuICAgIGlmICh0aGlzLmdldENhcHRhaW5DcmV3Q291bnQoY2FwdG9yT3duZXJJZCkgPCBFU0NPUlRfQ1JFV19USFJFU0hPTEQpIHJldHVybiBmYWxzZTtcbiAgICBjb25zdCBleGlzdGluZyA9IHRoaXMuZ2V0RXNjb3J0c0J5T3duZXIoY2FwdG9yT3duZXJJZCk7XG4gICAgaWYgKGV4aXN0aW5nLmxlbmd0aCA+PSBNQVhfRVNDT1JUX1NISVBTKSByZXR1cm4gZmFsc2U7XG5cbiAgICBjb25zdCB1c2VkU2xvdHMgPSBuZXcgU2V0KGV4aXN0aW5nLm1hcCgoZSkgPT4gZS5mb3JtYXRpb25TbG90KSk7XG4gICAgbGV0IHNsb3QgPSAwO1xuICAgIHdoaWxlICh1c2VkU2xvdHMuaGFzKHNsb3QpICYmIHNsb3QgPCBNQVhfRVNDT1JUX1NISVBTKSBzbG90Kys7XG5cbiAgICBjb25zdCBzaG9ydE5hbWUgPSB2aWN0aW1OYW1lLnJlcGxhY2UoL14oQ2FwdFxcLnxDYXB0YWluKVxccyovaSwgJycpO1xuICAgIHRoaXMuZXNjb3J0cy5wdXNoKHtcbiAgICAgIGlkOiB0aGlzLm5leHRFc2NvcnRJZCsrLFxuICAgICAgb3duZXJJZDogY2FwdG9yT3duZXJJZCxcbiAgICAgIG5hbWU6IGBFc2NvcnQgJHtzaG9ydE5hbWV9YCxcbiAgICAgIHgsXG4gICAgICB6LFxuICAgICAgeWF3LFxuICAgICAgc3BlZWQ6IGNhcHRvclNwZWVkICogMC44LFxuICAgICAgaHA6IDc1LFxuICAgICAgbWF4SHA6IDc1LFxuICAgICAgY3JldzogNCxcbiAgICAgIGNhbm5vbkNvb2xkb3duOiAxLjUsXG4gICAgICBmb3JtYXRpb25TbG90OiBzbG90LFxuICAgICAgd2F2ZUhlYXZlLFxuICAgICAgd2F2ZVBpdGNoLFxuICAgICAgd2F2ZVJvbGwsXG4gICAgfSk7XG5cbiAgICB0aGlzLmV2ZW50cy5wdXNoKHtcbiAgICAgIHR5cGU6ICdjYXB0dXJlJyxcbiAgICAgIHgsXG4gICAgICB6LFxuICAgICAgb3duZXI6IGNhcHRvck93bmVySWQsXG4gICAgICBwbGF5ZXJJZDogY2FwdG9yUGxheWVySWQsXG4gICAgICBsYWJlbDogY2FwdG9yUGxheWVySWQgIT09IHVuZGVmaW5lZCA/IGBFc2NvcnQgQ2xhaW1lZCEgKCR7c2hvcnROYW1lfSlgIDogdW5kZWZpbmVkLFxuICAgIH0pO1xuICAgIHJldHVybiB0cnVlO1xuICB9XG5cbiAgcHJpdmF0ZSBjYXB0dXJlRW5lbXlTaGlwKGNhcHRvcjogUGxheWVyU3RhdGUsIGFpOiBBSUNhcHRhaW5TdGF0ZSk6IGJvb2xlYW4ge1xuICAgIHJldHVybiB0aGlzLmNhcHR1cmVTaGlwRm9yT3duZXIoXG4gICAgICBjYXB0b3IuaWQsXG4gICAgICBhaS5uYW1lLFxuICAgICAgYWkueCxcbiAgICAgIGFpLnosXG4gICAgICBhaS55YXcsXG4gICAgICBjYXB0b3Iuc3BlZWQsXG4gICAgICBhaS53YXZlSGVhdmUsXG4gICAgICBhaS53YXZlUGl0Y2gsXG4gICAgICBhaS53YXZlUm9sbCxcbiAgICAgIGNhcHRvci5pZCxcbiAgICApO1xuICB9XG5cbiAgcHJpdmF0ZSBjYXB0dXJlUGxheWVyU2hpcEZvckFJKGFpOiBBSUNhcHRhaW5TdGF0ZSwgdmljdGltOiBQbGF5ZXJTdGF0ZSk6IGJvb2xlYW4ge1xuICAgIGlmIChhaS5jcmV3IDwgRVNDT1JUX0NSRVdfVEhSRVNIT0xEKSByZXR1cm4gZmFsc2U7XG4gICAgY29uc3QgYWlFc2NvcnRzID0gdGhpcy5nZXRFc2NvcnRzQnlPd25lcihhaS5vd25lcklkKTtcbiAgICBpZiAoYWlFc2NvcnRzLmxlbmd0aCA+PSBNQVhfRVNDT1JUX1NISVBTKSByZXR1cm4gZmFsc2U7XG5cbiAgICByZXR1cm4gdGhpcy5jYXB0dXJlU2hpcEZvck93bmVyKFxuICAgICAgYWkub3duZXJJZCxcbiAgICAgIHZpY3RpbS5uYW1lLFxuICAgICAgdmljdGltLngsXG4gICAgICB2aWN0aW0ueixcbiAgICAgIHZpY3RpbS55YXcsXG4gICAgICBhaS5zcGVlZCxcbiAgICAgIHZpY3RpbS53YXZlSGVhdmUsXG4gICAgICB2aWN0aW0ud2F2ZVBpdGNoLFxuICAgICAgdmljdGltLndhdmVSb2xsLFxuICAgICk7XG4gIH1cblxuICBwcml2YXRlIGNsZWFyTG9ja09uVGFyZ2V0KG93bmVySWQ6IE93bmVySWQpOiB2b2lkIHtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMucGxheWVyQ291bnQ7IGkrKykge1xuICAgICAgaWYgKHRoaXMucGxheWVyc1tpXS5sb2NrZWRUYXJnZXRPd25lcklkID09PSBvd25lcklkKSB7XG4gICAgICAgIHRoaXMucGxheWVyc1tpXS5sb2NrZWRUYXJnZXRPd25lcklkID0gbnVsbDtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHJlc29sdmVQbGF5ZXJWc0FJQm9hcmRpbmcocDogUGxheWVyU3RhdGUsIGFpOiBBSUNhcHRhaW5TdGF0ZSk6IHZvaWQge1xuICAgIGlmIChwLnNpbmtpbmcpIHJldHVybjtcbiAgICBwLmJvYXJkaW5nQ29vbGRvd24gPSBTSElQX0JPQVJESU5HX0NPT0xET1dOO1xuICAgIGFpLmJvYXJkaW5nQ29vbGRvd24gPSBTSElQX0JPQVJESU5HX0NPT0xET1dOO1xuXG4gICAgY29uc3QgcFBvd2VyID0gdGhpcy5nZXRQbGF5ZXJDb21iYXRQb3dlcihwKTtcbiAgICBjb25zdCBhaVBvd2VyID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpKTtcblxuICAgIHAuZW5lcmd5ID0gY2xhbXAocC5lbmVyZ3kgLSA5LCAwLCAxMDApO1xuICAgIGFpLmVuZXJneSA9IGNsYW1wKGFpLmVuZXJneSAtIDksIDAsIDEwMCk7XG4gICAgcC5zaGFrZSA9IDAuODtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2JyYXdsJywgeDogKHAueCArIGFpLngpICogMC41LCB6OiAocC56ICsgYWkueikgKiAwLjUgfSk7XG5cbiAgICBpZiAocFBvd2VyID49IGFpUG93ZXIpIHtcbiAgICAgIGNvbnN0IGNhcHR1cmVkID0gTWF0aC5taW4oNCwgTWF0aC5tYXgoMSwgTWF0aC5jZWlsKGFpLmNyZXcgKiAwLjM1KSkpO1xuICAgICAgYWkuY3JldyA9IE1hdGgubWF4KDAsIGFpLmNyZXcgLSBjYXB0dXJlZCk7XG4gICAgICBhaS5ocCA9IE1hdGgubWF4KDAsIGFpLmhwIC0gMjIpO1xuICAgICAgcC5jcmV3ICs9IGNhcHR1cmVkO1xuICAgICAgcC5wcmlzb25lcnNDYXB0dXJlZCArPSBjYXB0dXJlZDtcbiAgICAgIHAuZ29sZCArPSAzMDtcbiAgICAgIHAuc3VwcGxpZXMgKz0gMTU7XG4gICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBwLngsIHo6IHAueiwgcGxheWVySWQ6IHAuaWQgfSk7XG5cbiAgICAgIC8vIERlZmVhdCBlbmVteSBzaGlwIGlmIHRoZWlyIGNyZXcgaXMgYnJva2VuIG9yIGh1bGwgaXMgY3JpcHBsZWQgaW4gdGhlIGNsb3NlIHJhaWRcbiAgICAgIGlmIChhaS5jcmV3IDw9IDIgfHwgYWkuaHAgPD0gYWkubWF4SHAgKiAwLjQ1KSB7XG4gICAgICAgIGNvbnN0IHRvb2tTaGlwID0gdGhpcy5jYXB0dXJlRW5lbXlTaGlwKHAsIGFpKTtcbiAgICAgICAgdGhpcy5oYW5kbGVBSVRvdGFsQ3Jld0xvc3MoYWksIHRvb2tTaGlwKTtcbiAgICAgICAgaWYgKHRvb2tTaGlwKSB7XG4gICAgICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgICAgIHAsXG4gICAgICAgICAgICBgQ2xhaW1lZCAke2FpLm5hbWV9J3Mgc2hpcCBhcyB5b3VyIEVzY29ydCAoKyR7Y2FwdHVyZWR9IGNyZXcsICszMCBHb2xkKSFgLFxuICAgICAgICAgICAgJ2luZm8nLFxuICAgICAgICAgICAgNC4wLFxuICAgICAgICAgICk7XG4gICAgICAgIH0gZWxzZSBpZiAodGhpcy5nZXRQbGF5ZXJFc2NvcnRzKHAuaWQpLmxlbmd0aCA+PSBNQVhfRVNDT1JUX1NISVBTKSB7XG4gICAgICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgICAgIHAsXG4gICAgICAgICAgICBgU3VuayAke2FpLm5hbWV9ISBFc2NvcnQgc2xvdCBmdWxsICgxLzEpIFx1MjAxNCArJHtjYXB0dXJlZH0gY3JldywgKzMwIEdvbGQhYCxcbiAgICAgICAgICAgICdpbmZvJyxcbiAgICAgICAgICAgIDMuNCxcbiAgICAgICAgICApO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgICAgICBwLFxuICAgICAgICAgICAgYFN1bmsgJHthaS5uYW1lfSEgKyR7Y2FwdHVyZWR9IGNyZXcsICszMCBHb2xkIChOZWVkICR7RVNDT1JUX0NSRVdfVEhSRVNIT0xEfSsgY3JldyB0byBjbGFpbSBhbiBlc2NvcnQpYCxcbiAgICAgICAgICAgICdpbmZvJyxcbiAgICAgICAgICAgIDMuNixcbiAgICAgICAgICApO1xuICAgICAgICB9XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLnNldEFsZXJ0KHAsIGBCb2FyZGVkICR7YWkubmFtZX0hICske2NhcHR1cmVkfSBwcmlzb25lcnMgam9pbmVkIHlvdXIgY3JldywgKzMwIEdvbGQhYCwgJ2luZm8nLCAzLjIpO1xuICAgICAgfVxuICAgIH0gZWxzZSB7XG4gICAgICBjb25zdCBjYXB0dXJlZCA9IE1hdGgubWluKDQsIE1hdGgubWF4KDEsIE1hdGguY2VpbChwLmNyZXcgKiAwLjI4KSkpO1xuICAgICAgcC5jcmV3ID0gTWF0aC5tYXgoMCwgcC5jcmV3IC0gY2FwdHVyZWQpO1xuICAgICAgcC5ocCA9IE1hdGgubWF4KDAsIHAuaHAgLSAxOCk7XG4gICAgICBhaS5jcmV3ID0gTWF0aC5taW4oYWkubWF4Q3JldywgYWkuY3JldyArIGNhcHR1cmVkKTtcbiAgICAgIGFpLmdvbGQgKz0gMjA7XG4gICAgICBsZXQgdG9va1NoaXAgPSBmYWxzZTtcbiAgICAgIGlmIChwLmNyZXcgPD0gMCB8fCBwLmhwIDw9IDApIHtcbiAgICAgICAgdG9va1NoaXAgPSB0aGlzLmNhcHR1cmVQbGF5ZXJTaGlwRm9yQUkoYWksIHApO1xuICAgICAgfVxuICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgcCxcbiAgICAgICAgdG9va1NoaXBcbiAgICAgICAgICA/IGAke2FpLm5hbWV9IHdvbiB0aGUgYm9hcmRpbmcgYW5kIGNsYWltZWQgYW4gZXNjb3J0ISAoLSR7Y2FwdHVyZWR9IGNyZXcpYFxuICAgICAgICAgIDogYCR7YWkubmFtZX0gd29uIHRoZSBib2FyZGluZyEgLSR7Y2FwdHVyZWR9IGNyZXcgY2FwdHVyZWQhYCxcbiAgICAgICAgJ2RhbmdlcicsXG4gICAgICAgIDMuNixcbiAgICAgICk7XG4gICAgICBpZiAocC5jcmV3IDw9IDAgfHwgcC5ocCA8PSAwKSB7XG4gICAgICAgIHRoaXMuaGFuZGxlVG90YWxDcmV3TG9zcyhwKTtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHJlc29sdmVBSVZzQUlCb2FyZGluZyhhdHRhY2tlcjogQUlDYXB0YWluU3RhdGUsIGRlZmVuZGVyOiBBSUNhcHRhaW5TdGF0ZSk6IHZvaWQge1xuICAgIGF0dGFja2VyLmJvYXJkaW5nQ29vbGRvd24gPSBTSElQX0JPQVJESU5HX0NPT0xET1dOO1xuICAgIGRlZmVuZGVyLmJvYXJkaW5nQ29vbGRvd24gPSBTSElQX0JPQVJESU5HX0NPT0xET1dOO1xuXG4gICAgY29uc3QgYXRrUG93ZXIgPSB0aGlzLmdldEFJQ29tYmF0UG93ZXIoYXR0YWNrZXIpO1xuICAgIGNvbnN0IGRlZlBvd2VyID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGRlZmVuZGVyKTtcblxuICAgIGF0dGFja2VyLmVuZXJneSA9IGNsYW1wKGF0dGFja2VyLmVuZXJneSAtIDgsIDAsIDEwMCk7XG4gICAgZGVmZW5kZXIuZW5lcmd5ID0gY2xhbXAoZGVmZW5kZXIuZW5lcmd5IC0gOCwgMCwgMTAwKTtcbiAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2JyYXdsJywgeDogKGF0dGFja2VyLnggKyBkZWZlbmRlci54KSAqIDAuNSwgejogKGF0dGFja2VyLnogKyBkZWZlbmRlci56KSAqIDAuNSB9KTtcblxuICAgIGlmIChhdGtQb3dlciA+PSBkZWZQb3dlcikge1xuICAgICAgY29uc3QgY2FwdHVyZWQgPSBNYXRoLm1pbig0LCBNYXRoLm1heCgxLCBNYXRoLmNlaWwoZGVmZW5kZXIuY3JldyAqIDAuMykpKTtcbiAgICAgIGRlZmVuZGVyLmNyZXcgPSBNYXRoLm1heCgwLCBkZWZlbmRlci5jcmV3IC0gY2FwdHVyZWQpO1xuICAgICAgZGVmZW5kZXIuaHAgPSBNYXRoLm1heCgwLCBkZWZlbmRlci5ocCAtIDIyKTtcbiAgICAgIGF0dGFja2VyLmNyZXcgPSBNYXRoLm1pbihhdHRhY2tlci5tYXhDcmV3LCBhdHRhY2tlci5jcmV3ICsgY2FwdHVyZWQpO1xuICAgICAgYXR0YWNrZXIuZ29sZCArPSAyNTtcbiAgICAgIGF0dGFja2VyLnN1cHBsaWVzICs9IDEwO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogYXR0YWNrZXIueCwgejogYXR0YWNrZXIueiB9KTtcbiAgICAgIGlmIChkZWZlbmRlci5jcmV3IDw9IDIgfHwgZGVmZW5kZXIuaHAgPD0gZGVmZW5kZXIubWF4SHAgKiAwLjQ1KSB7XG4gICAgICAgIGNvbnN0IHRvb2tTaGlwID0gdGhpcy5jYXB0dXJlU2hpcEZvck93bmVyKFxuICAgICAgICAgIGF0dGFja2VyLm93bmVySWQsXG4gICAgICAgICAgZGVmZW5kZXIubmFtZSxcbiAgICAgICAgICBkZWZlbmRlci54LFxuICAgICAgICAgIGRlZmVuZGVyLnosXG4gICAgICAgICAgZGVmZW5kZXIueWF3LFxuICAgICAgICAgIGF0dGFja2VyLnNwZWVkLFxuICAgICAgICAgIGRlZmVuZGVyLndhdmVIZWF2ZSxcbiAgICAgICAgICBkZWZlbmRlci53YXZlUGl0Y2gsXG4gICAgICAgICAgZGVmZW5kZXIud2F2ZVJvbGwsXG4gICAgICAgICk7XG4gICAgICAgIHRoaXMuaGFuZGxlQUlUb3RhbENyZXdMb3NzKGRlZmVuZGVyLCB0b29rU2hpcCk7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IGNhcHR1cmVkID0gTWF0aC5taW4oNCwgTWF0aC5tYXgoMSwgTWF0aC5jZWlsKGF0dGFja2VyLmNyZXcgKiAwLjMpKSk7XG4gICAgICBhdHRhY2tlci5jcmV3ID0gTWF0aC5tYXgoMCwgYXR0YWNrZXIuY3JldyAtIGNhcHR1cmVkKTtcbiAgICAgIGF0dGFja2VyLmhwID0gTWF0aC5tYXgoMCwgYXR0YWNrZXIuaHAgLSAyMik7XG4gICAgICBkZWZlbmRlci5jcmV3ID0gTWF0aC5taW4oZGVmZW5kZXIubWF4Q3JldywgZGVmZW5kZXIuY3JldyArIGNhcHR1cmVkKTtcbiAgICAgIGRlZmVuZGVyLmdvbGQgKz0gMjU7XG4gICAgICBkZWZlbmRlci5zdXBwbGllcyArPSAxMDtcbiAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY29pbicsIHg6IGRlZmVuZGVyLngsIHo6IGRlZmVuZGVyLnogfSk7XG4gICAgICBpZiAoYXR0YWNrZXIuY3JldyA8PSAyIHx8IGF0dGFja2VyLmhwIDw9IGF0dGFja2VyLm1heEhwICogMC40NSkge1xuICAgICAgICBjb25zdCB0b29rU2hpcCA9IHRoaXMuY2FwdHVyZVNoaXBGb3JPd25lcihcbiAgICAgICAgICBkZWZlbmRlci5vd25lcklkLFxuICAgICAgICAgIGF0dGFja2VyLm5hbWUsXG4gICAgICAgICAgYXR0YWNrZXIueCxcbiAgICAgICAgICBhdHRhY2tlci56LFxuICAgICAgICAgIGF0dGFja2VyLnlhdyxcbiAgICAgICAgICBkZWZlbmRlci5zcGVlZCxcbiAgICAgICAgICBhdHRhY2tlci53YXZlSGVhdmUsXG4gICAgICAgICAgYXR0YWNrZXIud2F2ZVBpdGNoLFxuICAgICAgICAgIGF0dGFja2VyLndhdmVSb2xsLFxuICAgICAgICApO1xuICAgICAgICB0aGlzLmhhbmRsZUFJVG90YWxDcmV3TG9zcyhhdHRhY2tlciwgdG9va1NoaXApO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgaGFuZGxlQUlTdW5rKGFpOiBBSUNhcHRhaW5TdGF0ZSwgYXR0YWNrZXI6IFBsYXllclN0YXRlIHwgbnVsbCwgY2FwdHVyZWRCeUFJID0gZmFsc2UpOiB2b2lkIHtcbiAgICBjb25zdCBjYXB0dXJlZCA9IE1hdGgubWluKDMsIE1hdGgubWF4KDEsIE1hdGguY2VpbChhaS5jcmV3ICogMC4yNSkpKTtcbiAgICBsZXQgdG9va1NoaXAgPSBjYXB0dXJlZEJ5QUk7XG4gICAgaWYgKGF0dGFja2VyKSB7XG4gICAgICBhdHRhY2tlci5jcmV3ICs9IGNhcHR1cmVkO1xuICAgICAgYXR0YWNrZXIucHJpc29uZXJzQ2FwdHVyZWQgKz0gY2FwdHVyZWQ7XG4gICAgICBhdHRhY2tlci5nb2xkICs9IDQ1O1xuICAgICAgYXR0YWNrZXIuc3VwcGxpZXMgKz0gMjI7XG4gICAgICB0b29rU2hpcCA9IHRoaXMuY2FwdHVyZUVuZW15U2hpcChhdHRhY2tlciwgYWkpO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogYWkueCwgejogYWkueiwgcGxheWVySWQ6IGF0dGFja2VyLmlkIH0pO1xuICAgICAgaWYgKHRvb2tTaGlwKSB7XG4gICAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgICAgYXR0YWNrZXIsXG4gICAgICAgICAgYENsYWltZWQgJHthaS5uYW1lfSdzIHNoaXAgYXMgeW91ciBFc2NvcnQgKCske2NhcHR1cmVkfSBjcmV3LCArNDUgR29sZCkhYCxcbiAgICAgICAgICAnaW5mbycsXG4gICAgICAgICAgNC4wLFxuICAgICAgICApO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgdGhpcy5zZXRBbGVydChhdHRhY2tlciwgYFN1bmsgJHthaS5uYW1lfSEgKyR7Y2FwdHVyZWR9IHByaXNvbmVycywgKzQ1IEdvbGQsICsyMiBTdXBwbGllcyFgLCAnaW5mbycsIDMuNCk7XG4gICAgICB9XG4gICAgfVxuICAgIC8vIERpc21pc3MgYW55IGVzY29ydCB0aGlzIEFJIG93bmVkIHNvIGl0IHNpbmtzIGNsZWFubHkgdG9vXG4gICAgdGhpcy5kaXNtaXNzT3duZXJFc2NvcnRzKGFpLm93bmVySWQpO1xuICAgIC8vIFBsYXkgc2lua2luZyBhbmltYXRpb24gaWYgdGhlIHNoaXAgd2FzIG5vdCBjbGFpbWVkIGFzIGFuIGVzY29ydFxuICAgIGlmICghdG9va1NoaXApIHtcbiAgICAgIHRoaXMuc3Bhd25TaW5raW5nU2hpcChhaS5vd25lcklkLCBhaS54LCBhaS56LCBhaS55YXcsIDEuMyk7XG4gICAgfSBlbHNlIHtcbiAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnc3BsYXNoJywgeDogYWkueCwgejogYWkueiB9KTtcbiAgICB9XG4gICAgdGhpcy5jbGVhckxvY2tPblRhcmdldChhaS5vd25lcklkKTtcbiAgICBpZiAoYWkuYWN0aXZlUmFpZElzbGFuZElkICE9PSBudWxsKSB7XG4gICAgICBjb25zdCBpc2wgPSB0aGlzLmlzbGFuZHNbYWkuYWN0aXZlUmFpZElzbGFuZElkXTtcbiAgICAgIGlmIChpc2wgJiYgaXNsLnVuZGVyUmFpZEJ5ID09PSBhaS5vd25lcklkKSB7XG4gICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgIGlzbC5yYWlkUHJvZ3Jlc3MgPSAwO1xuICAgICAgfVxuICAgICAgYWkuYWN0aXZlUmFpZElzbGFuZElkID0gbnVsbDtcbiAgICB9XG4gICAgYWkucmVzcGF3blRpbWVyID0gMTYuMDtcbiAgICBhaS5ocCA9IDA7XG4gICAgYWkuc3BlZWQgPSAwO1xuICB9XG5cbiAgcHJpdmF0ZSBoYW5kbGVBSVRvdGFsQ3Jld0xvc3MoYWk6IEFJQ2FwdGFpblN0YXRlLCBjYXB0dXJlZEFzRXNjb3J0ID0gZmFsc2UpOiB2b2lkIHtcbiAgICAvLyBDYW5jZWwgYW55IGFjdGl2ZSByYWlkLCBkaXNtaXNzIEFJJ3MgZXNjb3J0LCBhbmQgc2luayBBSSBzaGlwIGlmIG5vdCBjbGFpbWVkXG4gICAgdGhpcy5jbGVhckxvY2tPblRhcmdldChhaS5vd25lcklkKTtcbiAgICB0aGlzLmRpc21pc3NPd25lckVzY29ydHMoYWkub3duZXJJZCk7XG4gICAgaWYgKCFjYXB0dXJlZEFzRXNjb3J0KSB7XG4gICAgICB0aGlzLnNwYXduU2lua2luZ1NoaXAoYWkub3duZXJJZCwgYWkueCwgYWkueiwgYWkueWF3LCAxLjMpO1xuICAgIH1cbiAgICBpZiAoYWkuYWN0aXZlUmFpZElzbGFuZElkICE9PSBudWxsKSB7XG4gICAgICBjb25zdCByID0gdGhpcy5pc2xhbmRzW2FpLmFjdGl2ZVJhaWRJc2xhbmRJZF07XG4gICAgICBpZiAociAmJiByLnVuZGVyUmFpZEJ5ID09PSBhaS5vd25lcklkKSB7XG4gICAgICAgIHIudW5kZXJSYWlkQnkgPSBudWxsO1xuICAgICAgICByLnJhaWRQcm9ncmVzcyA9IDA7XG4gICAgICB9XG4gICAgICBhaS5hY3RpdmVSYWlkSXNsYW5kSWQgPSBudWxsO1xuICAgIH1cbiAgICBhaS5yZXNwYXduVGltZXIgPSAxNi4wO1xuICAgIGFpLmhwID0gMDtcbiAgICBhaS5jcmV3ID0gMDtcbiAgICBhaS5zcGVlZCA9IDA7XG4gIH1cblxuICBwcml2YXRlIGZpcmVBSUJyb2Fkc2lkZUF0T3duZXIoYWk6IEFJQ2FwdGFpblN0YXRlLCB0YXJnZXRPd25lcklkOiBPd25lcklkLCB0eDogbnVtYmVyLCB0ejogbnVtYmVyKTogdm9pZCB7XG4gICAgYWkuY2Fubm9uQ29vbGRvd24gPSBNYXRoLm1heCgzLjgsIDUuNCAtIGFpLnNraWxsICogMC45KTtcbiAgICBhaS5lbmVyZ3kgPSBjbGFtcChhaS5lbmVyZ3kgLSAyLjUsIDAsIDEwMCk7XG4gICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub24nLCB4OiBhaS54LCB6OiBhaS56LCB0eCwgdHogfSk7XG4gICAgY29uc3QgZG1nID0gTWF0aC5yb3VuZCgoMTEgKyBhaS53ZWFwb25zQm9udXMgKiAzKSAqICgwLjggKyBhaS5za2lsbCAqIDAuMjUpKTtcbiAgICBpZiAodGFyZ2V0T3duZXJJZCA9PT0gMCB8fCB0YXJnZXRPd25lcklkID09PSAxKSB7XG4gICAgICBjb25zdCB0cCA9IHRoaXMucGxheWVyc1t0YXJnZXRPd25lcklkXTtcbiAgICAgIGlmICh0cC5zaW5raW5nKSByZXR1cm47XG4gICAgICB0cC5ocCA9IE1hdGgubWF4KDAsIHRwLmhwIC0gZG1nKTtcbiAgICAgIHRwLnNoYWtlID0gTWF0aC5tYXgodHAuc2hha2UsIDAuNTUpO1xuICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub25faGl0JywgeDogdHAueCwgejogdHAueiwgcGxheWVySWQ6IHRwLmlkIH0pO1xuICAgICAgdGhpcy5zZXRBbGVydCh0cCwgYCR7YWkubmFtZX0gZmlyZWQgYnJvYWRzaWRlISAoLSR7ZG1nfSBIdWxsKWAsICdkYW5nZXInLCAyLjIpO1xuICAgICAgaWYgKHRwLmhwIDw9IDApIHtcbiAgICAgICAgY29uc3QgdG9va1NoaXAgPSB0aGlzLmNhcHR1cmVQbGF5ZXJTaGlwRm9yQUkoYWksIHRwKTtcbiAgICAgICAgY29uc3QgcmVzcGF3biA9IHRoaXMuZmluZFJlc3Bhd25Mb2NhdGlvbihcbiAgICAgICAgICB0cC5pZCxcbiAgICAgICAgICB0cC54LFxuICAgICAgICAgIHRwLnosXG4gICAgICAgICAgUExBWUVSX1NUQVJUX1hbdHAuaWRdLFxuICAgICAgICAgIHRwLmlkID09PSAwID8gNCA6IC00LFxuICAgICAgICApO1xuICAgICAgICB0aGlzLnN0YXJ0UGxheWVyU2lua2luZyhcbiAgICAgICAgICB0cCxcbiAgICAgICAgICByZXNwYXduLngsXG4gICAgICAgICAgcmVzcGF3bi56LFxuICAgICAgICAgIE1hdGguZmxvb3IodHAubWF4SHAgKiAwLjY1KSxcbiAgICAgICAgICBNYXRoLm1heCgyLCB0cC5jcmV3IC0gMSksXG4gICAgICAgICAgZmFsc2UsXG4gICAgICAgICk7XG4gICAgICAgIGNvbnN0IGNhcHR1cmVOb3RlID0gdG9va1NoaXAgPyBgICR7YWkubmFtZX0gY2xhaW1lZCBhbiBlc2NvcnQhYCA6ICcnO1xuICAgICAgICB0aGlzLnNldEFsZXJ0KFxuICAgICAgICAgIHRwLFxuICAgICAgICAgIHJlc3Bhd24uaXNsYW5kTmFtZVxuICAgICAgICAgICAgPyBgU3VuayBieSAke2FpLm5hbWV9ISBSZWdyb3VwaW5nIGF0ICR7cmVzcGF3bi5pc2xhbmROYW1lfS4uLiR7Y2FwdHVyZU5vdGV9YFxuICAgICAgICAgICAgOiBgU3VuayBieSAke2FpLm5hbWV9ISBSZXR1cm5pbmcgdG8gYmFzZS4uLiR7Y2FwdHVyZU5vdGV9YCxcbiAgICAgICAgICAnZGFuZ2VyJyxcbiAgICAgICAgICAzLjgsXG4gICAgICAgICk7XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIGNvbnN0IG90aGVyQUkgPSB0aGlzLmFpQ2FwdGFpbnNbdGFyZ2V0T3duZXJJZCAtIDJdO1xuICAgICAgaWYgKG90aGVyQUkgJiYgb3RoZXJBSS5yZXNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICBvdGhlckFJLmhwID0gTWF0aC5tYXgoMCwgb3RoZXJBSS5ocCAtIGRtZyk7XG4gICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2Fubm9uX2hpdCcsIHg6IG90aGVyQUkueCwgejogb3RoZXJBSS56IH0pO1xuICAgICAgICBpZiAob3RoZXJBSS5ocCA8PSAwKSB7XG4gICAgICAgICAgY29uc3QgdG9va1NoaXAgPSB0aGlzLmNhcHR1cmVTaGlwRm9yT3duZXIoXG4gICAgICAgICAgICBhaS5vd25lcklkLFxuICAgICAgICAgICAgb3RoZXJBSS5uYW1lLFxuICAgICAgICAgICAgb3RoZXJBSS54LFxuICAgICAgICAgICAgb3RoZXJBSS56LFxuICAgICAgICAgICAgb3RoZXJBSS55YXcsXG4gICAgICAgICAgICBhaS5zcGVlZCxcbiAgICAgICAgICAgIG90aGVyQUkud2F2ZUhlYXZlLFxuICAgICAgICAgICAgb3RoZXJBSS53YXZlUGl0Y2gsXG4gICAgICAgICAgICBvdGhlckFJLndhdmVSb2xsLFxuICAgICAgICAgICk7XG4gICAgICAgICAgdGhpcy5oYW5kbGVBSVN1bmsob3RoZXJBSSwgbnVsbCwgdG9va1NoaXApO1xuICAgICAgICAgIGFpLmNyZXcgPSBNYXRoLm1pbihhaS5tYXhDcmV3LCBhaS5jcmV3ICsgMik7XG4gICAgICAgICAgYWkuZ29sZCArPSAzNTtcbiAgICAgICAgICBhaS5zdXBwbGllcyArPSAxNTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdHJ5QUlPcHBvcnR1bmlzdGljQ29tYmF0KGFpOiBBSUNhcHRhaW5TdGF0ZSk6IHZvaWQge1xuICAgIGlmIChhaS5jYW5ub25Db29sZG93biA+IDAgJiYgYWkuYm9hcmRpbmdDb29sZG93biA+IDApIHJldHVybjtcbiAgICBjb25zdCBhaVBvd2VyID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpKTtcblxuICAgIC8vIENoZWNrIG5lYXJieSBlbmVteSBzaGlwcyAoYm90aCBvdGhlciBBSSBjYXB0YWlucyBhbmQgYWN0aXZlIHBsYXllcnMpXG4gICAgbGV0IGNsb3Nlc3RPd25lcjogT3duZXJJZCA9IC0xO1xuICAgIGxldCBjbG9zZXN0RGlzdCA9IENBTk5PTl9SQU5HRTtcbiAgICBsZXQgY2xvc2VzdFggPSAwO1xuICAgIGxldCBjbG9zZXN0WiA9IDA7XG4gICAgbGV0IGNsb3Nlc3RQb3dlciA9IEluZmluaXR5O1xuXG4gICAgZm9yIChjb25zdCBvdGhlciBvZiB0aGlzLmFpQ2FwdGFpbnMpIHtcbiAgICAgIGlmIChvdGhlci5pZCA9PT0gYWkuaWQgfHwgb3RoZXIucmVzcGF3blRpbWVyID4gMCkgY29udGludWU7XG4gICAgICBjb25zdCBkID0gZGlzdDJEKGFpLngsIGFpLnosIG90aGVyLngsIG90aGVyLnopO1xuICAgICAgaWYgKGQgPD0gY2xvc2VzdERpc3QpIHtcbiAgICAgICAgY2xvc2VzdERpc3QgPSBkO1xuICAgICAgICBjbG9zZXN0T3duZXIgPSBvdGhlci5vd25lcklkO1xuICAgICAgICBjbG9zZXN0WCA9IG90aGVyLng7XG4gICAgICAgIGNsb3Nlc3RaID0gb3RoZXIuejtcbiAgICAgICAgY2xvc2VzdFBvd2VyID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKG90aGVyKTtcbiAgICAgIH1cbiAgICB9XG4gICAgZm9yIChsZXQgcGkgPSAwOyBwaSA8IHRoaXMucGxheWVyQ291bnQ7IHBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbcGldO1xuICAgICAgY29uc3QgZCA9IGRpc3QyRChhaS54LCBhaS56LCBwLngsIHAueik7XG4gICAgICBpZiAoZCA8PSBjbG9zZXN0RGlzdCkge1xuICAgICAgICBjbG9zZXN0RGlzdCA9IGQ7XG4gICAgICAgIGNsb3Nlc3RPd25lciA9IHAuaWQ7XG4gICAgICAgIGNsb3Nlc3RYID0gcC54O1xuICAgICAgICBjbG9zZXN0WiA9IHAuejtcbiAgICAgICAgY2xvc2VzdFBvd2VyID0gdGhpcy5nZXRQbGF5ZXJDb21iYXRQb3dlcihwKTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBpZiAoY2xvc2VzdE93bmVyID09PSAtMSkgcmV0dXJuO1xuXG4gICAgaWYgKGNsb3Nlc3REaXN0IDw9IEJPQVJESU5HX1JBTkdFICYmIGFpLmJvYXJkaW5nQ29vbGRvd24gPD0gMCAmJiBhaVBvd2VyID49IGNsb3Nlc3RQb3dlciAqIDAuOTUpIHtcbiAgICAgIGlmIChjbG9zZXN0T3duZXIgPT09IDAgfHwgY2xvc2VzdE93bmVyID09PSAxKSB7XG4gICAgICAgIHRoaXMucmVzb2x2ZVBsYXllclZzQUlCb2FyZGluZyh0aGlzLnBsYXllcnNbY2xvc2VzdE93bmVyXSwgYWkpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3Qgb3RoZXJBSSA9IHRoaXMuYWlDYXB0YWluc1tjbG9zZXN0T3duZXIgLSAyXTtcbiAgICAgICAgaWYgKG90aGVyQUkgJiYgb3RoZXJBSS5yZXNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICAgIHRoaXMucmVzb2x2ZUFJVnNBSUJvYXJkaW5nKGFpLCBvdGhlckFJKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0gZWxzZSBpZiAoY2xvc2VzdERpc3QgPD0gQ0FOTk9OX1JBTkdFICYmIGFpLmNhbm5vbkNvb2xkb3duIDw9IDApIHtcbiAgICAgIHRoaXMuZmlyZUFJQnJvYWRzaWRlQXRPd25lcihhaSwgY2xvc2VzdE93bmVyLCBjbG9zZXN0WCwgY2xvc2VzdFopO1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlQUlDYXB0YWluKGFpOiBBSUNhcHRhaW5TdGF0ZSwgZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGlmIChhaS5yZXNwYXduVGltZXIgPiAwKSB7XG4gICAgICBhaS5yZXNwYXduVGltZXIgLT0gZHQ7XG4gICAgICBpZiAoYWkucmVzcGF3blRpbWVyIDw9IDApIHtcbiAgICAgICAgYWkucmVzcGF3blRpbWVyID0gMDtcbiAgICAgICAgY29uc3QgcmVzcGF3biA9IHRoaXMuZmluZFJlc3Bhd25Mb2NhdGlvbihhaS5vd25lcklkLCBhaS54LCBhaS56LCBhaS5ob21lWCwgYWkuaG9tZVopO1xuICAgICAgICBhaS54ID0gcmVzcGF3bi54O1xuICAgICAgICBhaS56ID0gcmVzcGF3bi56O1xuICAgICAgICBhaS5ocCA9IE1hdGgucm91bmQoYWkubWF4SHAgKiAwLjg1KTtcbiAgICAgICAgYWkuY3JldyA9IGFpLnRpZXIgPT09ICd3ZWFrJyA/IDYgOiBhaS50aWVyID09PSAnYXZlcmFnZScgPyA5IDogMTI7XG4gICAgICAgIGFpLmVuZXJneSA9IDg1O1xuICAgICAgICBhaS5zYXRpc2ZhY3Rpb24gPSA4MjtcbiAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdleHBsb3JlJztcbiAgICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDAuNTtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBhaS5jYW5ub25Db29sZG93biA9IE1hdGgubWF4KDAsIGFpLmNhbm5vbkNvb2xkb3duIC0gZHQpO1xuICAgIGFpLmJvYXJkaW5nQ29vbGRvd24gPSBNYXRoLm1heCgwLCBhaS5ib2FyZGluZ0Nvb2xkb3duIC0gZHQpO1xuICAgIGFpLnRyYWRlQ29vbGRvd24gPSBNYXRoLm1heCgwLCBhaS50cmFkZUNvb2xkb3duIC0gZHQpO1xuXG4gICAgLy8gU2VsZi1tYWludGVuYW5jZSAoZWF0L2RyaW5rL3Bhc3NpdmUgaHVsbCBwYXRjaCBcdTIwMTQgc2xpZ2h0bHkgZmFzdGVyIGRyYWluKVxuICAgIGFpLmVuZXJneSA9IGNsYW1wKGFpLmVuZXJneSAtIGR0ICogMC40NCwgMjAsIDEwMCk7XG4gICAgYWkuc2F0aXNmYWN0aW9uID0gY2xhbXAoYWkuc2F0aXNmYWN0aW9uIC0gZHQgKiAwLjMwLCAxNSwgMTAwKTtcbiAgICBpZiAoYWkuZW5lcmd5IDwgNTUgJiYgYWkuZm9vZCA+PSAxMCkge1xuICAgICAgYWkuZm9vZCAtPSAxMDtcbiAgICAgIGFpLmVuZXJneSA9IGNsYW1wKGFpLmVuZXJneSArIDMwLCAwLCAxMDApO1xuICAgIH1cbiAgICBpZiAoYWkuc2F0aXNmYWN0aW9uIDwgNjAgJiYgYWkuZHJpbmtzID49IDgpIHtcbiAgICAgIGFpLmRyaW5rcyAtPSA4O1xuICAgICAgYWkuc2F0aXNmYWN0aW9uID0gY2xhbXAoYWkuc2F0aXNmYWN0aW9uICsgMzAsIDAsIDEwMCk7XG4gICAgfVxuICAgIGlmIChhaS5ocCA8IGFpLm1heEhwICYmIGFpLmFjdGl2ZVJhaWRJc2xhbmRJZCA9PT0gbnVsbCAmJiBhaS50YXJnZXRUeXBlID09PSAncmV0cmVhdCcpIHtcbiAgICAgIGFpLmhwID0gTWF0aC5taW4oYWkubWF4SHAsIGFpLmhwICsgZHQgKiA0LjUpO1xuICAgIH1cblxuICAgIC8vIFN0b3JtICYgd2F2ZSBzYW1wbGluZyBmb3IgQUkgc2hpcCAobWlsZGx5IGRhbWFnZXMgaHVsbCBoZWFsdGggJiBjcmV3IG1vb2QgaW5zaWRlIHN0b3JtcylcbiAgICBjb25zdCBzdG9ybSA9IHRoaXMuc2FtcGxlU3Rvcm1BdChhaS54LCBhaS56KTtcbiAgICBhaS5pblN0b3JtSW50ZW5zaXR5ID0gc3Rvcm0uaW50ZW5zaXR5O1xuICAgIGlmIChzdG9ybS5pbnRlbnNpdHkgPiAwLjEyKSB7XG4gICAgICBjb25zdCBkaWZmQ2ZnID0gRElGRklDVUxUWV9TRVRUSU5HU1t0aGlzLmRpZmZpY3VsdHldO1xuICAgICAgYWkuaHAgPSBNYXRoLm1heCgxMCwgYWkuaHAgLSBkdCAqIFNUT1JNX0hVTExfRFBTICogc3Rvcm0uaW50ZW5zaXR5ICogZGlmZkNmZy5zdG9ybVN0cmVuZ3RoTXVsdCk7XG4gICAgICBhaS5zYXRpc2ZhY3Rpb24gPSBjbGFtcChhaS5zYXRpc2ZhY3Rpb24gLSBkdCAqIFNUT1JNX01PT0RfRFBTICogc3Rvcm0uaW50ZW5zaXR5ICogZGlmZkNmZy5zYXREcmFpbk11bHQsIDE1LCAxMDApO1xuICAgIH1cbiAgICBjb25zdCB3YXZlID0gdGhpcy5jb21wdXRlV2F2ZU1vdGlvbihhaS54LCBhaS56LCBhaS55YXcsIHN0b3JtLmludGVuc2l0eSwgYWkuaWQgKiAxLjEgKyAwLjUpO1xuICAgIGFpLndhdmVIZWF2ZSA9IHdhdmUuaGVhdmU7XG4gICAgYWkud2F2ZVBpdGNoID0gd2F2ZS5waXRjaDtcbiAgICBhaS53YXZlUm9sbCA9IHdhdmUucm9sbDtcblxuICAgIC8vIFdoaWxlIGFjdGl2ZWx5IHJhaWRpbmcgYW4gaXNsYW5kLCBjaGVjayBpZiBvdXRtYXRjaGVkIGFuZCByZXRyZWF0IGlmIG5lZWRlZFxuICAgIGlmIChhaS5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwpIHtcbiAgICAgIGNvbnN0IGlzbCA9IHRoaXMuaXNsYW5kc1thaS5hY3RpdmVSYWlkSXNsYW5kSWRdO1xuICAgICAgaWYgKCFpc2wgfHwgaXNsLnVuZGVyUmFpZEJ5ICE9PSBhaS5vd25lcklkKSB7XG4gICAgICAgIGFpLmFjdGl2ZVJhaWRJc2xhbmRJZCA9IG51bGw7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBjb25zdCBhaVBvdyA9IHRoaXMuZ2V0QUlDb21iYXRQb3dlcihhaSk7XG4gICAgICAgIGNvbnN0IGRlZlBvdyA9IHRoaXMuZ2V0SXNsYW5kRGVmZW5zZVBvd2VyKGlzbCwgYWkub3duZXJJZCk7XG4gICAgICAgIGlmIChhaS5jcmV3IDw9IDMgJiYgYWlQb3cgPCBkZWZQb3cgKiAwLjg1KSB7XG4gICAgICAgICAgLy8gU21hcnQgQUkgcmV0cmVhdHMgd2hlbiBvdXRtYXRjaGVkIVxuICAgICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgICAgaXNsLnJhaWRQcm9ncmVzcyA9IDA7XG4gICAgICAgICAgYWkuYWN0aXZlUmFpZElzbGFuZElkID0gbnVsbDtcbiAgICAgICAgICBhaS54ICs9IE1hdGguY29zKGlzbC5kb2NrQW5nbGUpICogNi4wO1xuICAgICAgICAgIGFpLnogKz0gTWF0aC5zaW4oaXNsLmRvY2tBbmdsZSkgKiA2LjA7XG4gICAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdyZXRyZWF0JztcbiAgICAgICAgICBhaS50YXJnZXRYID0gYWkuaG9tZVg7XG4gICAgICAgICAgYWkudGFyZ2V0WiA9IGFpLmhvbWVaO1xuICAgICAgICAgIGFpLmRlY2lzaW9uVGltZXIgPSAyLjY7XG4gICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgYWkuc3BlZWQgPSAwO1xuICAgICAgICAgIHJldHVybjtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFRhY3RpY2FsIERlY2lzaW9uIE1ha2luZ1xuICAgIGFpLmRlY2lzaW9uVGltZXIgLT0gZHQ7XG4gICAgaWYgKGFpLmRlY2lzaW9uVGltZXIgPD0gMCkge1xuICAgICAgYWkuZGVjaXNpb25UaW1lciA9IGNsYW1wKDIuMSAtIGFpLnNraWxsICogMC42NSwgMC45LCAxLjkpICsgTWF0aC5yYW5kb20oKSAqIDAuNTtcbiAgICAgIHRoaXMuY2hvb3NlQUlUYXJnZXQoYWkpO1xuICAgIH1cblxuICAgIC8vIEV4ZWN1dGUgb3Bwb3J0dW5pc3RpYyBjb21iYXQgb3IgdHJhZGUgd2hlbiBpbiByYW5nZSBvZiB0YXJnZXRcbiAgICBpZiAoYWkudGFyZ2V0VHlwZSA9PT0gJ3NoaXAnKSB7XG4gICAgICBjb25zdCB0YXJnZXRQb3MgPSB0aGlzLmdldFNoaXBUYXJnZXRJbmZvKGFpLnRhcmdldElkKTtcbiAgICAgIGlmICghdGFyZ2V0UG9zIHx8IHRhcmdldFBvcy5jcmV3IDw9IDApIHtcbiAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdleHBsb3JlJztcbiAgICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDAuMjtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFpLnRhcmdldFggPSB0YXJnZXRQb3MueDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IHRhcmdldFBvcy56O1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKGFpLngsIGFpLnosIHRhcmdldFBvcy54LCB0YXJnZXRQb3Mueik7XG4gICAgICAgIGNvbnN0IGFpUG93ID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpKTtcblxuICAgICAgICAvLyBSZXRyZWF0IGlmIHN1ZGRlbmx5IGhlYXZpbHkgb3V0bWF0Y2hlZFxuICAgICAgICBpZiAoYWkuaHAgPCBhaS5tYXhIcCAqIDAuMjggfHwgdGFyZ2V0UG9zLnBvd2VyID4gYWlQb3cgKiAxLjM4KSB7XG4gICAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdyZXRyZWF0JztcbiAgICAgICAgICBhaS50YXJnZXRYID0gYWkuaG9tZVg7XG4gICAgICAgICAgYWkudGFyZ2V0WiA9IGFpLmhvbWVaO1xuICAgICAgICB9IGVsc2UgaWYgKGQgPD0gQk9BUkRJTkdfUkFOR0UgJiYgYWkuYm9hcmRpbmdDb29sZG93biA8PSAwICYmIGFpUG93ID49IHRhcmdldFBvcy5wb3dlciAqIDAuOTIpIHtcbiAgICAgICAgICBpZiAoYWkudGFyZ2V0SWQgPT09IDAgfHwgYWkudGFyZ2V0SWQgPT09IDEpIHtcbiAgICAgICAgICAgIHRoaXMucmVzb2x2ZVBsYXllclZzQUlCb2FyZGluZyh0aGlzLnBsYXllcnNbYWkudGFyZ2V0SWRdLCBhaSk7XG4gICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgIGNvbnN0IG90aGVyQUkgPSB0aGlzLmFpQ2FwdGFpbnNbYWkudGFyZ2V0SWQgLSAyXTtcbiAgICAgICAgICAgIGlmIChvdGhlckFJICYmIG90aGVyQUkucmVzcGF3blRpbWVyIDw9IDApIHtcbiAgICAgICAgICAgICAgdGhpcy5yZXNvbHZlQUlWc0FJQm9hcmRpbmcoYWksIG90aGVyQUkpO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIGlmIChkIDw9IENBTk5PTl9SQU5HRSAmJiBhaS5jYW5ub25Db29sZG93biA8PSAwKSB7XG4gICAgICAgICAgdGhpcy5maXJlQUlCcm9hZHNpZGVBdE93bmVyKGFpLCBhaS50YXJnZXRJZCwgdGFyZ2V0UG9zLngsIHRhcmdldFBvcy56KTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0gZWxzZSBpZiAoYWkudGFyZ2V0VHlwZSA9PT0gJ21lcmNoYW50Jykge1xuICAgICAgY29uc3QgbXMgPSB0aGlzLm1lcmNoYW50c1thaS50YXJnZXRJZF07XG4gICAgICBpZiAoIW1zKSB7XG4gICAgICAgIGFpLnRhcmdldFR5cGUgPSAnZXhwbG9yZSc7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBhaS50YXJnZXRYID0gbXMueDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IG1zLno7XG4gICAgICAgIGlmIChkaXN0MkQoYWkueCwgYWkueiwgbXMueCwgbXMueikgPD0gTUVSQ0hBTlRfVFJBREVfUkFOR0UgJiYgYWkudHJhZGVDb29sZG93biA8PSAwKSB7XG4gICAgICAgICAgYWkudHJhZGVDb29sZG93biA9IDE0LjA7XG4gICAgICAgICAgYWkuZm9vZCArPSAxODtcbiAgICAgICAgICBhaS5kcmlua3MgKz0gMTQ7XG4gICAgICAgICAgYWkuaHAgPSBNYXRoLm1pbihhaS5tYXhIcCwgYWkuaHAgKyAyMCk7XG4gICAgICAgICAgYWkuZ29sZCArPSAxNTtcbiAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBhaS54LCB6OiBhaS56IH0pO1xuICAgICAgICAgIGFpLnRhcmdldFR5cGUgPSAnZXhwbG9yZSc7XG4gICAgICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDAuNjtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH0gZWxzZSBpZiAoYWkudGFyZ2V0VHlwZSA9PT0gJ2lzbGFuZCcpIHtcbiAgICAgIGNvbnN0IGlzbCA9IHRoaXMuaXNsYW5kc1thaS50YXJnZXRJZF07XG4gICAgICBpZiAoIWlzbCkge1xuICAgICAgICBhaS50YXJnZXRUeXBlID0gJ2V4cGxvcmUnO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgYWkudGFyZ2V0WCA9IGlzbC5kb2NrWDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IGlzbC5kb2NrWjtcbiAgICAgICAgaWYgKGRpc3QyRChhaS54LCBhaS56LCBpc2wuZG9ja1gsIGlzbC5kb2NrWikgPD0gRE9DS19JTlRFUkFDVF9SQURJVVMpIHtcbiAgICAgICAgICBpZiAoaXNsLm93bmVyID09PSBhaS5vd25lcklkKSB7XG4gICAgICAgICAgICBjb25zdCBnb3RGb29kID0gTWF0aC5mbG9vcihpc2wuc3RvcmVkRm9vZCk7XG4gICAgICAgICAgICBjb25zdCBnb3REcmlua3MgPSBNYXRoLmZsb29yKGlzbC5zdG9yZWREcmlua3MpO1xuICAgICAgICAgICAgY29uc3QgZ290U3VwID0gTWF0aC5mbG9vcihpc2wuc3RvcmVkU3VwcGxpZXMpO1xuICAgICAgICAgICAgYWkuZm9vZCArPSBnb3RGb29kO1xuICAgICAgICAgICAgYWkuZHJpbmtzICs9IGdvdERyaW5rcztcbiAgICAgICAgICAgIGFpLnN1cHBsaWVzICs9IGdvdFN1cDtcbiAgICAgICAgICAgIGlzbC5zdG9yZWRGb29kID0gMDtcbiAgICAgICAgICAgIGlzbC5zdG9yZWREcmlua3MgPSAwO1xuICAgICAgICAgICAgaXNsLnN0b3JlZFN1cHBsaWVzID0gMDtcbiAgICAgICAgICAgIGFpLmhwID0gTWF0aC5taW4oYWkubWF4SHAsIGFpLmhwICsgMjIpO1xuICAgICAgICAgICAgLy8gUmVjcnVpdCBsb2NhbCBzYWlsb3IgaWYgaXNsYW5kIGhhZCBnb29kIHN0b3Jlcywgb3IgYmFsYW5jZSBzaGlwL2dhcnJpc29uIGNyZXdcbiAgICAgICAgICAgIGlmIChnb3RGb29kID49IDEyICYmIGdvdERyaW5rcyA+PSA4ICYmIGFpLmNyZXcgPCBhaS5tYXhDcmV3KSB7XG4gICAgICAgICAgICAgIGFpLmNyZXcgPSBNYXRoLm1pbihhaS5tYXhDcmV3LCBhaS5jcmV3ICsgMSk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBpZiAoYWkuY3JldyA8IDggJiYgaXNsLmdhcnJpc29uID4gMykge1xuICAgICAgICAgICAgICBjb25zdCB0YWtlID0gTWF0aC5taW4oMiwgaXNsLmdhcnJpc29uIC0gMyk7XG4gICAgICAgICAgICAgIGlzbC5nYXJyaXNvbiAtPSB0YWtlO1xuICAgICAgICAgICAgICBhaS5jcmV3ID0gTWF0aC5taW4oYWkubWF4Q3JldywgYWkuY3JldyArIHRha2UpO1xuICAgICAgICAgICAgfSBlbHNlIGlmIChhaS5jcmV3ID4gOCAmJiBpc2wuZ2Fycmlzb24gPCAxMCkge1xuICAgICAgICAgICAgICBhaS5jcmV3IC09IDI7XG4gICAgICAgICAgICAgIGlzbC5nYXJyaXNvbiArPSAyO1xuICAgICAgICAgICAgfVxuICAgICAgICAgICAgLy8gSWYgdGhpcyBpc2xhbmQgaXMgY3VycmVudGx5IHVuZGVyIHJhaWQsIGxpbmdlciB0byByZWluZm9yY2UgZGVmZW5zZTsgb3RoZXJ3aXNlIG1vdmUgb25cbiAgICAgICAgICAgIGlmIChpc2wudW5kZXJSYWlkQnkgPT09IG51bGwpIHtcbiAgICAgICAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdleHBsb3JlJztcbiAgICAgICAgICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDAuMzU7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfSBlbHNlIGlmIChpc2wub3duZXIgPT09IC0xICYmIGlzbC5nYXJyaXNvbiA9PT0gMCkge1xuICAgICAgICAgICAgaWYgKGFpLmNyZXcgPiAyKSB7XG4gICAgICAgICAgICAgIGNvbnN0IGxlYXZlID0gTWF0aC5taW4oQ09MT05JWkVfTUlOX0dBUlJJU09OLCBNYXRoLm1heCgxLCBhaS5jcmV3IC0gMikpO1xuICAgICAgICAgICAgICBhaS5jcmV3IC09IGxlYXZlO1xuICAgICAgICAgICAgICBpc2wub3duZXIgPSBhaS5vd25lcklkO1xuICAgICAgICAgICAgICBpc2wuZ2Fycmlzb24gPSBsZWF2ZTtcbiAgICAgICAgICAgICAgaXNsLnN0b3JlZEZvb2QgPSAwO1xuICAgICAgICAgICAgICBpc2wuc3RvcmVkRHJpbmtzID0gMDtcbiAgICAgICAgICAgICAgaXNsLnN0b3JlZFN1cHBsaWVzID0gMDtcbiAgICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICd0ZXJyaXRvcnlfc2hpZnQnLCB4OiBpc2wueCwgejogaXNsLnosIG93bmVyOiBhaS5vd25lcklkIH0pO1xuICAgICAgICAgICAgICB0aGlzLmNoZWNrV2luQ29uZGl0aW9uKCk7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgICBhaS50YXJnZXRUeXBlID0gJ2V4cGxvcmUnO1xuICAgICAgICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDAuNDtcbiAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgY29uc3QgYWlQb3cgPSB0aGlzLmdldEFJQ29tYmF0UG93ZXIoYWkpO1xuICAgICAgICAgICAgY29uc3QgZGVmUG93ID0gdGhpcy5nZXRJc2xhbmREZWZlbnNlUG93ZXIoaXNsLCBhaS5vd25lcklkKTtcbiAgICAgICAgICAgIGlmIChpc2wudW5kZXJSYWlkQnkgPT09IG51bGwgJiYgYWlQb3cgPiBkZWZQb3cgKiAwLjkyICYmIGFpLmNyZXcgPj0gMikge1xuICAgICAgICAgICAgICBpc2wudW5kZXJSYWlkQnkgPSBhaS5vd25lcklkO1xuICAgICAgICAgICAgICBpc2wucmFpZFByb2dyZXNzID0gMDtcbiAgICAgICAgICAgICAgaXNsLnJhaWRUaWNrVGltZXIgPSAwLjY7XG4gICAgICAgICAgICAgIGlzbC5pbml0aWFsRGVmZW5kZXJzID0gTWF0aC5tYXgoMSwgaXNsLmdhcnJpc29uKTtcbiAgICAgICAgICAgICAgaXNsLnJhaWRBdHRhY2tlclN0YXJ0Q3JldyA9IGFpLmNyZXc7XG4gICAgICAgICAgICAgIGFpLmFjdGl2ZVJhaWRJc2xhbmRJZCA9IGlzbC5pZDtcbiAgICAgICAgICAgICAgYWkuc3BlZWQgPSAwO1xuICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbicsIHg6IGFpLngsIHo6IGFpLnosIHR4OiBpc2wueCwgdHo6IGlzbC56IH0pO1xuICAgICAgICAgICAgICBpZiAoaXNsLm93bmVyID09PSAwIHx8IGlzbC5vd25lciA9PT0gMSkge1xuICAgICAgICAgICAgICAgIGNvbnN0IGRlZlAgPSB0aGlzLnBsYXllcnNbaXNsLm93bmVyXTtcbiAgICAgICAgICAgICAgICB0aGlzLnNldEFsZXJ0KGRlZlAsIGBBTEVSVCEgJHthaS5uYW1lfSBpcyByYWlkaW5nICR7aXNsLm5hbWV9IWAsICdkYW5nZXInLCA0LjUpO1xuICAgICAgICAgICAgICAgIGRlZlAuc2hha2UgPSBNYXRoLm1heChkZWZQLnNoYWtlLCAwLjY1KTtcbiAgICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2FsZXJ0JywgeDogaXNsLngsIHo6IGlzbC56LCBwbGF5ZXJJZDogaXNsLm93bmVyIH0pO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIHJldHVybjtcbiAgICAgICAgICAgIH0gZWxzZSB7XG4gICAgICAgICAgICAgIGFpLnRhcmdldFR5cGUgPSAnZXhwbG9yZSc7XG4gICAgICAgICAgICAgIGFpLmRlY2lzaW9uVGltZXIgPSAwLjQ7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gT3Bwb3J0dW5pc3RpYyBzZWEgY29tYmF0IGFnYWluc3QgYW55IHBhc3Npbmcgcml2YWwgc2hpcCAoQUkgb3IgcGxheWVyKVxuICAgIGlmIChhaS50YXJnZXRUeXBlICE9PSAnc2hpcCcgJiYgYWkudGFyZ2V0VHlwZSAhPT0gJ3JldHJlYXQnICYmIGFpLmFjdGl2ZVJhaWRJc2xhbmRJZCA9PT0gbnVsbCkge1xuICAgICAgdGhpcy50cnlBSU9wcG9ydHVuaXN0aWNDb21iYXQoYWkpO1xuICAgIH1cblxuICAgIC8vIFN0ZWVyIHRvd2FyZCAodGFyZ2V0WCwgdGFyZ2V0WilcbiAgICBjb25zdCBkeCA9IGFpLnRhcmdldFggLSBhaS54O1xuICAgIGNvbnN0IGR6ID0gYWkudGFyZ2V0WiAtIGFpLno7XG4gICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICBpZiAoZGlzdCA8IDEwICYmIChhaS50YXJnZXRUeXBlID09PSAnZXhwbG9yZScgfHwgYWkudGFyZ2V0VHlwZSA9PT0gJ3JldHJlYXQnKSkge1xuICAgICAgYWkuZGVjaXNpb25UaW1lciA9IDA7XG4gICAgfVxuXG4gICAgY29uc3QgZGVzaXJlZFlhdyA9IE1hdGguYXRhbjIoLWR4LCAtZHopO1xuICAgIGNvbnN0IGRpZmYgPSBub3JtYWxpemVBbmdsZShkZXNpcmVkWWF3IC0gYWkueWF3KTtcbiAgICBjb25zdCBtYXhUdXJuID0gU0hJUF9UVVJOX1NQRUVEICogKDAuOCArIGFpLnNraWxsICogMC4yKSAqICgxIC0gc3Rvcm0uaW50ZW5zaXR5ICogMC4yMik7XG4gICAgY29uc3QgdGFyZ2V0VHVybiA9IGNsYW1wKGRpZmYgKiAyLjIsIC1tYXhUdXJuLCBtYXhUdXJuKTtcbiAgICBjb25zdCB0dXJuTGVycCA9IE1hdGgubWF4KDIuNiwgOS41IC0gc3Rvcm0uaW50ZW5zaXR5ICogNi4wKTtcbiAgICBhaS50dXJuVmVsICs9ICh0YXJnZXRUdXJuIC0gYWkudHVyblZlbCkgKiBNYXRoLm1pbigxLCBkdCAqIHR1cm5MZXJwKTtcbiAgICBhaS55YXcgPSBub3JtYWxpemVBbmdsZShhaS55YXcgKyBhaS50dXJuVmVsICogZHQpO1xuXG4gICAgY29uc3QgbGV2ZWxNdWx0ID0gMSArIChhaS5zcGVlZExldmVsIC0gMSkgKiAwLjE0O1xuICAgIGNvbnN0IGJhc2VTcGQgPSBTSElQX0JBU0VfU1BFRUQgKiAoMC42OCArIGFpLnNraWxsICogMC4xNikgKiBsZXZlbE11bHQ7XG4gICAgY29uc3QgZnggPSAtTWF0aC5zaW4oYWkueWF3KTtcbiAgICBjb25zdCBmeiA9IC1NYXRoLmNvcyhhaS55YXcpO1xuICAgIGNvbnN0IHdpbmRNYWcgPSBNYXRoLmh5cG90KHN0b3JtLndpbmRYLCBzdG9ybS53aW5kWik7XG4gICAgY29uc3QgYWxpZ24gPSB3aW5kTWFnID4gMC4wMSA/IChmeCAqIHN0b3JtLndpbmRYICsgZnogKiBzdG9ybS53aW5kWikgLyB3aW5kTWFnIDogMDtcbiAgICBjb25zdCBzdG9ybVNwZCA9XG4gICAgICBzdG9ybS5pbnRlbnNpdHkgPiAwLjA4XG4gICAgICAgID8gMSArIChhbGlnbiA+PSAwID8gYWxpZ24gKiBTVE9STV9UQUlMV0lORF9CT05VUyA6IGFsaWduICogU1RPUk1fSEVBRFdJTkRfUEVOQUxUWSkgKiBzdG9ybS5pbnRlbnNpdHlcbiAgICAgICAgOiAxO1xuICAgIGNvbnN0IHRhcmdldFNwZCA9IGJhc2VTcGQgKiBzdG9ybVNwZCAqIChNYXRoLmFicyhkaWZmKSA+IDEuMyA/IDAuNTUgOiAxLjApO1xuICAgIGFpLnNwZWVkICs9ICh0YXJnZXRTcGQgLSBhaS5zcGVlZCkgKiBNYXRoLm1pbigxLCBkdCAqIDMuNSk7XG5cbiAgICBjb25zdCBkcmlmdFggPSBzdG9ybS53aW5kWCAqIDAuNTUgKyBNYXRoLmNvcyh0aGlzLnN3ZWxsQW5nbGUpICogdGhpcy5zd2VsbEludGVuc2l0eSAqIDIuMDtcbiAgICBjb25zdCBkcmlmdFogPSBzdG9ybS53aW5kWiAqIDAuNTUgKyBNYXRoLnNpbih0aGlzLnN3ZWxsQW5nbGUpICogdGhpcy5zd2VsbEludGVuc2l0eSAqIDIuMDtcbiAgICBhaS54ID0gY2xhbXAoYWkueCArIChmeCAqIGFpLnNwZWVkICsgZHJpZnRYKSAqIGR0LCAtV09STERfSEFMRl9TSVpFICsgMTQsIFdPUkxEX0hBTEZfU0laRSAtIDE0KTtcbiAgICBhaS56ID0gY2xhbXAoYWkueiArIChmeiAqIGFpLnNwZWVkICsgZHJpZnRaKSAqIGR0LCAtV09STERfSEFMRl9TSVpFICsgMTQsIFdPUkxEX0hBTEZfU0laRSAtIDE0KTtcblxuICAgIC8vIElzbGFuZCBzb2xpZCBjb2xsaXNpb24gcHVzaC1vdXRcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiB0aGlzLmlzbGFuZHMpIHtcbiAgICAgIGNvbnN0IGl4ID0gYWkueCAtIGlzbC54O1xuICAgICAgY29uc3QgaXogPSBhaS56IC0gaXNsLno7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChpeCwgaXopO1xuICAgICAgY29uc3QgbWluRCA9IGlzbC5yYWRpdXMgKyAzLjA7XG4gICAgICBpZiAoZCA8IG1pbkQgJiYgZCA+IDAuMDAxKSB7XG4gICAgICAgIGFpLnggPSBpc2wueCArIChpeCAvIGQpICogbWluRDtcbiAgICAgICAgYWkueiA9IGlzbC56ICsgKGl6IC8gZCkgKiBtaW5EO1xuICAgICAgfVxuICAgIH1cbiAgICBmb3IgKGNvbnN0IHRpIG9mIHRoaXMudHJlYXN1cmVJc2xhbmRzKSB7XG4gICAgICBjb25zdCBpeCA9IGFpLnggLSB0aS54O1xuICAgICAgY29uc3QgaXogPSBhaS56IC0gdGkuejtcbiAgICAgIGNvbnN0IGQgPSBNYXRoLmh5cG90KGl4LCBpeik7XG4gICAgICBjb25zdCBtaW5EID0gdGkucmFkaXVzICsgMi44O1xuICAgICAgaWYgKGQgPCBtaW5EICYmIGQgPiAwLjAwMSkge1xuICAgICAgICBhaS54ID0gdGkueCArIChpeCAvIGQpICogbWluRDtcbiAgICAgICAgYWkueiA9IHRpLnogKyAoaXogLyBkKSAqIG1pbkQ7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBnZXRTaGlwVGFyZ2V0SW5mbyhvd25lcklkOiBPd25lcklkKTogeyB4OiBudW1iZXI7IHo6IG51bWJlcjsgY3JldzogbnVtYmVyOyBwb3dlcjogbnVtYmVyIH0gfCBudWxsIHtcbiAgICBpZiAob3duZXJJZCA9PT0gMCB8fCBvd25lcklkID09PSAxKSB7XG4gICAgICBpZiAob3duZXJJZCA9PT0gMSAmJiB0aGlzLnBsYXllckNvdW50ID09PSAxKSByZXR1cm4gbnVsbDtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbb3duZXJJZF07XG4gICAgICByZXR1cm4geyB4OiBwLngsIHo6IHAueiwgY3JldzogcC5jcmV3LCBwb3dlcjogdGhpcy5nZXRQbGF5ZXJDb21iYXRQb3dlcihwKSB9O1xuICAgIH1cbiAgICBjb25zdCBhaSA9IHRoaXMuYWlDYXB0YWluc1tvd25lcklkIC0gMl07XG4gICAgaWYgKCFhaSB8fCBhaS5yZXNwYXduVGltZXIgPiAwKSByZXR1cm4gbnVsbDtcbiAgICByZXR1cm4geyB4OiBhaS54LCB6OiBhaS56LCBjcmV3OiBhaS5jcmV3LCBwb3dlcjogdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpKSB9O1xuICB9XG5cbiAgcHJpdmF0ZSBjaG9vc2VBSVRhcmdldChhaTogQUlDYXB0YWluU3RhdGUpOiB2b2lkIHtcbiAgICBjb25zdCBhaVBvd2VyID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpKTtcblxuICAgIC8vIDEuIFJldHJlYXQgaWYgaGVhdmlseSBkYW1hZ2VkIG9yIHZlcnkgbG93IGNyZXdcbiAgICBpZiAoYWkuaHAgPCBhaS5tYXhIcCAqIDAuMzAgfHwgYWkuY3JldyA8PSAzKSB7XG4gICAgICBhaS50YXJnZXRUeXBlID0gJ3JldHJlYXQnO1xuICAgICAgbGV0IGJlc3RPd25lZDogSXNsYW5kU3RhdGUgfCBudWxsID0gbnVsbDtcbiAgICAgIGxldCBiZXN0RCA9IEluZmluaXR5O1xuICAgICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICAgIGlmIChpc2wub3duZXIgIT09IGFpLm93bmVySWQpIGNvbnRpbnVlO1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKGFpLngsIGFpLnosIGlzbC5kb2NrWCwgaXNsLmRvY2taKTtcbiAgICAgICAgaWYgKGQgPCBiZXN0RCkge1xuICAgICAgICAgIGJlc3REID0gZDtcbiAgICAgICAgICBiZXN0T3duZWQgPSBpc2w7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGlmIChiZXN0T3duZWQpIHtcbiAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdpc2xhbmQnO1xuICAgICAgICBhaS50YXJnZXRJZCA9IGJlc3RPd25lZC5pZDtcbiAgICAgICAgYWkudGFyZ2V0WCA9IGJlc3RPd25lZC5kb2NrWDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IGJlc3RPd25lZC5kb2NrWjtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGFpLnRhcmdldFggPSBhaS5ob21lWDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IGFpLmhvbWVaO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDIuIFJ1c2ggdG8gZGVmZW5kIGFuIG93bmVkIGlzbGFuZCBjdXJyZW50bHkgdW5kZXIgcmFpZCFcbiAgICBsZXQgcmFpZGVkT3duZWQ6IElzbGFuZFN0YXRlIHwgbnVsbCA9IG51bGw7XG4gICAgbGV0IHJhaWRlZERpc3QgPSAyMjA7XG4gICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICBpZiAoaXNsLm93bmVyID09PSBhaS5vd25lcklkICYmIGlzbC51bmRlclJhaWRCeSAhPT0gbnVsbCkge1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKGFpLngsIGFpLnosIGlzbC5kb2NrWCwgaXNsLmRvY2taKTtcbiAgICAgICAgaWYgKGQgPCByYWlkZWREaXN0KSB7XG4gICAgICAgICAgcmFpZGVkRGlzdCA9IGQ7XG4gICAgICAgICAgcmFpZGVkT3duZWQgPSBpc2w7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKHJhaWRlZE93bmVkKSB7XG4gICAgICBhaS50YXJnZXRUeXBlID0gJ2lzbGFuZCc7XG4gICAgICBhaS50YXJnZXRJZCA9IHJhaWRlZE93bmVkLmlkO1xuICAgICAgYWkudGFyZ2V0WCA9IHJhaWRlZE93bmVkLmRvY2tYO1xuICAgICAgYWkudGFyZ2V0WiA9IHJhaWRlZE93bmVkLmRvY2taO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDMuIFRyYWRlIHdpdGggbmVhcmJ5IG1lcmNoYW50IGlmIGxvdyBvbiBzdXBwbGllcy9IUFxuICAgIGlmIChhaS50cmFkZUNvb2xkb3duIDw9IDAgJiYgKGFpLmhwIDwgYWkubWF4SHAgKiAwLjY4IHx8IGFpLmZvb2QgPCAxOCB8fCBhaS5kcmlua3MgPCAxMikpIHtcbiAgICAgIGxldCBiZXN0TTogTWVyY2hhbnRTaGlwU3RhdGUgfCBudWxsID0gbnVsbDtcbiAgICAgIGxldCBiZXN0TUQgPSAxMTU7XG4gICAgICBmb3IgKGNvbnN0IG1zIG9mIHRoaXMubWVyY2hhbnRzKSB7XG4gICAgICAgIGNvbnN0IGQgPSBkaXN0MkQoYWkueCwgYWkueiwgbXMueCwgbXMueik7XG4gICAgICAgIGlmIChkIDwgYmVzdE1EKSB7XG4gICAgICAgICAgYmVzdE1EID0gZDtcbiAgICAgICAgICBiZXN0TSA9IG1zO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgICBpZiAoYmVzdE0pIHtcbiAgICAgICAgYWkudGFyZ2V0VHlwZSA9ICdtZXJjaGFudCc7XG4gICAgICAgIGFpLnRhcmdldElkID0gYmVzdE0uaWQ7XG4gICAgICAgIGFpLnRhcmdldFggPSBiZXN0TS54O1xuICAgICAgICBhaS50YXJnZXRaID0gYmVzdE0uejtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDQuIEFjdGl2ZWx5IGh1bnQgcml2YWwgc2hpcHMgKGJvdGggb3RoZXIgQUkgY2FwdGFpbnMgQU5EIGFjdGl2ZSBwbGF5ZXJzKSB3aGVuIGhhdmluZyBhIHBvd2VyIGVkZ2VcbiAgICBjb25zdCBodW50UmFuZ2UgPSBhaS50aWVyID09PSAnc3Ryb25nJyA/IDE5NSA6IGFpLnRpZXIgPT09ICdhdmVyYWdlJyA/IDE1NSA6IDExMDtcbiAgICBjb25zdCBwb3dlclJhdGlvTmVlZGVkID0gYWkudGllciA9PT0gJ3N0cm9uZycgPyAwLjkwIDogYWkudGllciA9PT0gJ2F2ZXJhZ2UnID8gMS4wIDogMS4xMjtcbiAgICBsZXQgYmVzdFNoaXBPd25lcjogT3duZXJJZCA9IC0xO1xuICAgIGxldCBiZXN0U2hpcFNjb3JlID0gSW5maW5pdHk7XG5cbiAgICBmb3IgKGxldCBwaSA9IDA7IHBpIDwgdGhpcy5wbGF5ZXJDb3VudDsgcGkrKykge1xuICAgICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twaV07XG4gICAgICBjb25zdCBkID0gZGlzdDJEKGFpLngsIGFpLnosIHAueCwgcC56KTtcbiAgICAgIGNvbnN0IHBQb3cgPSB0aGlzLmdldFBsYXllckNvbWJhdFBvd2VyKHApO1xuICAgICAgaWYgKGQgPCBodW50UmFuZ2UgJiYgYWlQb3dlciA+PSBwUG93ICogcG93ZXJSYXRpb05lZWRlZCkge1xuICAgICAgICBjb25zdCBzYyA9IGQgLSAoYWlQb3dlciAtIHBQb3cpICogNTtcbiAgICAgICAgaWYgKHNjIDwgYmVzdFNoaXBTY29yZSkge1xuICAgICAgICAgIGJlc3RTaGlwU2NvcmUgPSBzYztcbiAgICAgICAgICBiZXN0U2hpcE93bmVyID0gcC5pZDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgICBmb3IgKGNvbnN0IG90aGVyIG9mIHRoaXMuYWlDYXB0YWlucykge1xuICAgICAgaWYgKG90aGVyLmlkID09PSBhaS5pZCB8fCBvdGhlci5yZXNwYXduVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGQgPSBkaXN0MkQoYWkueCwgYWkueiwgb3RoZXIueCwgb3RoZXIueik7XG4gICAgICBjb25zdCBvUG93ID0gdGhpcy5nZXRBSUNvbWJhdFBvd2VyKG90aGVyKTtcbiAgICAgIGlmIChkIDwgaHVudFJhbmdlICYmIGFpUG93ZXIgPj0gb1BvdyAqIHBvd2VyUmF0aW9OZWVkZWQpIHtcbiAgICAgICAgY29uc3Qgc2MgPSBkIC0gKGFpUG93ZXIgLSBvUG93KSAqIDU7XG4gICAgICAgIGlmIChzYyA8IGJlc3RTaGlwU2NvcmUpIHtcbiAgICAgICAgICBiZXN0U2hpcFNjb3JlID0gc2M7XG4gICAgICAgICAgYmVzdFNoaXBPd25lciA9IG90aGVyLm93bmVySWQ7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGJlc3RTaGlwT3duZXIgIT09IC0xKSB7XG4gICAgICBjb25zdCBpbmZvID0gdGhpcy5nZXRTaGlwVGFyZ2V0SW5mbyhiZXN0U2hpcE93bmVyKTtcbiAgICAgIGlmIChpbmZvKSB7XG4gICAgICAgIGFpLnRhcmdldFR5cGUgPSAnc2hpcCc7XG4gICAgICAgIGFpLnRhcmdldElkID0gYmVzdFNoaXBPd25lcjtcbiAgICAgICAgYWkudGFyZ2V0WCA9IGluZm8ueDtcbiAgICAgICAgYWkudGFyZ2V0WiA9IGluZm8uejtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDUuIENvbG9uaXplIG5ldXRyYWwgaXNsYW5kcywgYWN0aXZlbHkgcmFpZCByaXZhbCBpc2xhbmRzIChBSSAmIHBsYXllciksIG9yIGNvbGxlY3QvcmVpbmZvcmNlIG93biBpc2xhbmRzXG4gICAgY29uc3QgcmFpZFJhdGlvTmVlZGVkID0gYWkudGllciA9PT0gJ3N0cm9uZycgPyAxLjAgOiBhaS50aWVyID09PSAnYXZlcmFnZScgPyAxLjA2IDogMS4xNTtcbiAgICBsZXQgYmVzdElzbDogSXNsYW5kU3RhdGUgfCBudWxsID0gbnVsbDtcbiAgICBsZXQgYmVzdElzbFNjb3JlID0gSW5maW5pdHk7XG4gICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICBpZiAoaXNsLnVuZGVyUmFpZEJ5ICE9PSBudWxsKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGQgPSBkaXN0MkQoYWkueCwgYWkueiwgaXNsLmRvY2tYLCBpc2wuZG9ja1opO1xuICAgICAgaWYgKGlzbC5vd25lciA9PT0gLTEgJiYgaXNsLmdhcnJpc29uID09PSAwICYmIGFpLmNyZXcgPj0gNCkge1xuICAgICAgICBjb25zdCBzYyA9IGQgKiAwLjgwO1xuICAgICAgICBpZiAoc2MgPCBiZXN0SXNsU2NvcmUpIHtcbiAgICAgICAgICBiZXN0SXNsU2NvcmUgPSBzYztcbiAgICAgICAgICBiZXN0SXNsID0gaXNsO1xuICAgICAgICB9XG4gICAgICB9IGVsc2UgaWYgKGlzbC5vd25lciAhPT0gYWkub3duZXJJZCkge1xuICAgICAgICBjb25zdCBkZWZQb3cgPSB0aGlzLmdldElzbGFuZERlZmVuc2VQb3dlcihpc2wsIGFpLm93bmVySWQpO1xuICAgICAgICBpZiAoYWlQb3dlciA+IGRlZlBvdyAqIHJhaWRSYXRpb05lZWRlZCkge1xuICAgICAgICAgIC8vIFByaW9yaXRpemUgcml2YWwtb3duZWQgaXNsYW5kcyAob3RoZXIgQUkgb3IgcGxheWVycykgc2xpZ2h0bHkgb3ZlciBndWFyZGVkIG5ldXRyYWxzXG4gICAgICAgICAgY29uc3Qgc2MgPSAoaXNsLm93bmVyICE9PSAtMSA/IGQgKiAwLjgyIDogZCAqIDAuOTIpICsgaXNsLmdhcnJpc29uICogNjtcbiAgICAgICAgICBpZiAoc2MgPCBiZXN0SXNsU2NvcmUpIHtcbiAgICAgICAgICAgIGJlc3RJc2xTY29yZSA9IHNjO1xuICAgICAgICAgICAgYmVzdElzbCA9IGlzbDtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0gZWxzZSBpZiAoaXNsLm93bmVyID09PSBhaS5vd25lcklkICYmIChpc2wuc3RvcmVkRm9vZCArIGlzbC5zdG9yZWRTdXBwbGllcyA+PSAzMCB8fCAoYWkuY3JldyA8IDggJiYgaXNsLmdhcnJpc29uID4gMykpKSB7XG4gICAgICAgIGNvbnN0IHNjID0gZCAqIDAuOTU7XG4gICAgICAgIGlmIChzYyA8IGJlc3RJc2xTY29yZSkge1xuICAgICAgICAgIGJlc3RJc2xTY29yZSA9IHNjO1xuICAgICAgICAgIGJlc3RJc2wgPSBpc2w7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG4gICAgaWYgKGJlc3RJc2wpIHtcbiAgICAgIGFpLnRhcmdldFR5cGUgPSAnaXNsYW5kJztcbiAgICAgIGFpLnRhcmdldElkID0gYmVzdElzbC5pZDtcbiAgICAgIGFpLnRhcmdldFggPSBiZXN0SXNsLmRvY2tYO1xuICAgICAgYWkudGFyZ2V0WiA9IGJlc3RJc2wuZG9ja1o7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gNi4gRXhwbG9yZSByYW5kb20gb3Blbi1vY2VhbiB3YXlwb2ludFxuICAgIGFpLnRhcmdldFR5cGUgPSAnZXhwbG9yZSc7XG4gICAgYWkudGFyZ2V0SWQgPSAtMTtcbiAgICBhaS50YXJnZXRYID0gKE1hdGgucmFuZG9tKCkgLSAwLjUpICogKFdPUkxEX0hBTEZfU0laRSAqIDEuNSk7XG4gICAgYWkudGFyZ2V0WiA9IChNYXRoLnJhbmRvbSgpIC0gMC41KSAqIChXT1JMRF9IQUxGX1NJWkUgKiAxLjUpO1xuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVFc2NvcnRzKGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBmb3JtYXRpb25PZmZzZXRzOiBBcnJheTx7IHNpZGU6IG51bWJlcjsgYmFjazogbnVtYmVyIH0+ID0gW1xuICAgICAgeyBzaWRlOiAtOC41LCBiYWNrOiA4LjUgfSxcbiAgICAgIHsgc2lkZTogOC41LCBiYWNrOiA4LjUgfSxcbiAgICAgIHsgc2lkZTogLTEzLjAsIGJhY2s6IDEzLjUgfSxcbiAgICAgIHsgc2lkZTogMTMuMCwgYmFjazogMTMuNSB9LFxuICAgIF07XG4gICAgY29uc3QgZGlmZkNmZyA9IERJRkZJQ1VMVFlfU0VUVElOR1NbdGhpcy5kaWZmaWN1bHR5XTtcblxuICAgIGZvciAoY29uc3QgZXNjIG9mIHRoaXMuZXNjb3J0cykge1xuICAgICAgaWYgKGVzYy5ocCA8PSAwKSBjb250aW51ZTtcbiAgICAgIGNvbnN0IGlzUGxheWVyT3duZXIgPSBlc2Mub3duZXJJZCA9PT0gMCB8fCBlc2Mub3duZXJJZCA9PT0gMTtcbiAgICAgIGNvbnN0IHBsYXllck93bmVyID0gaXNQbGF5ZXJPd25lciA/IHRoaXMucGxheWVyc1tlc2Mub3duZXJJZCBhcyAwIHwgMV0gOiBudWxsO1xuICAgICAgY29uc3QgYWlPd25lciA9ICFpc1BsYXllck93bmVyID8gdGhpcy5haUNhcHRhaW5zW2VzYy5vd25lcklkIC0gMl0gOiBudWxsO1xuICAgICAgaWYgKCFwbGF5ZXJPd25lciAmJiAhYWlPd25lcikgY29udGludWU7XG4gICAgICBjb25zdCBvd25lckFjdGl2ZSA9IHBsYXllck93bmVyICE9PSBudWxsIHx8IChhaU93bmVyICE9PSBudWxsICYmIGFpT3duZXIucmVzcGF3blRpbWVyIDw9IDApO1xuXG4gICAgICBlc2MuY2Fubm9uQ29vbGRvd24gPSBNYXRoLm1heCgwLCBlc2MuY2Fubm9uQ29vbGRvd24gLSBkdCk7XG5cbiAgICAgIGNvbnN0IHN0b3JtID0gdGhpcy5zYW1wbGVTdG9ybUF0KGVzYy54LCBlc2Mueik7XG4gICAgICBpZiAoc3Rvcm0uaW50ZW5zaXR5ID4gMC4xMikge1xuICAgICAgICBlc2MuaHAgPSBNYXRoLm1heCgxMiwgZXNjLmhwIC0gZHQgKiBTVE9STV9IVUxMX0RQUyAqIDAuNyAqIHN0b3JtLmludGVuc2l0eSAqIGRpZmZDZmcuc3Rvcm1TdHJlbmd0aE11bHQpO1xuICAgICAgfSBlbHNlIGlmIChlc2MuaHAgPCBlc2MubWF4SHApIHtcbiAgICAgICAgLy8gU2xvdyBwYXNzaXZlIGh1bGwgbWVuZCB3aGVuIHNhaWxpbmcgaW4gY2FsbSB3YXRlcnNcbiAgICAgICAgZXNjLmhwID0gTWF0aC5taW4oZXNjLm1heEhwLCBlc2MuaHAgKyBkdCAqIDEuMik7XG4gICAgICB9XG5cbiAgICAgIGNvbnN0IHdhdmUgPSB0aGlzLmNvbXB1dGVXYXZlTW90aW9uKGVzYy54LCBlc2MueiwgZXNjLnlhdywgc3Rvcm0uaW50ZW5zaXR5LCBlc2MuaWQgKiAxLjMgKyAyLjApO1xuICAgICAgZXNjLndhdmVIZWF2ZSA9IHdhdmUuaGVhdmU7XG4gICAgICBlc2Mud2F2ZVBpdGNoID0gd2F2ZS5waXRjaDtcbiAgICAgIGVzYy53YXZlUm9sbCA9IHdhdmUucm9sbDtcblxuICAgICAgaWYgKG93bmVyQWN0aXZlKSB7XG4gICAgICAgIGNvbnN0IG93bmVyWCA9IHBsYXllck93bmVyID8gcGxheWVyT3duZXIueCA6IGFpT3duZXIhLng7XG4gICAgICAgIGNvbnN0IG93bmVyWiA9IHBsYXllck93bmVyID8gcGxheWVyT3duZXIueiA6IGFpT3duZXIhLno7XG4gICAgICAgIGNvbnN0IG93bmVyWWF3ID0gcGxheWVyT3duZXIgPyBwbGF5ZXJPd25lci55YXcgOiBhaU93bmVyIS55YXc7XG4gICAgICAgIGNvbnN0IG93bmVyU3BlZWQgPSBwbGF5ZXJPd25lciA/IHBsYXllck93bmVyLnNwZWVkIDogYWlPd25lciEuc3BlZWQ7XG5cbiAgICAgICAgLy8gQ29tcHV0ZSBmb3JtYXRpb24gc2xvdCBwb3NpdGlvbiByZWxhdGl2ZSB0byBvd25lcidzIGhlYWRpbmdcbiAgICAgICAgY29uc3Qgc2xvdCA9IGZvcm1hdGlvbk9mZnNldHNbZXNjLmZvcm1hdGlvblNsb3QgJSBmb3JtYXRpb25PZmZzZXRzLmxlbmd0aF07XG4gICAgICAgIGNvbnN0IGZ4ID0gLU1hdGguc2luKG93bmVyWWF3KTtcbiAgICAgICAgY29uc3QgZnogPSAtTWF0aC5jb3Mob3duZXJZYXcpO1xuICAgICAgICBjb25zdCByeCA9IE1hdGguY29zKG93bmVyWWF3KTtcbiAgICAgICAgY29uc3QgcnogPSAtTWF0aC5zaW4ob3duZXJZYXcpO1xuXG4gICAgICAgIGNvbnN0IGdvYWxYID0gY2xhbXAoXG4gICAgICAgICAgb3duZXJYIC0gZnggKiBzbG90LmJhY2sgKyByeCAqIHNsb3Quc2lkZSxcbiAgICAgICAgICAtV09STERfSEFMRl9TSVpFICsgMTQsXG4gICAgICAgICAgV09STERfSEFMRl9TSVpFIC0gMTQsXG4gICAgICAgICk7XG4gICAgICAgIGNvbnN0IGdvYWxaID0gY2xhbXAoXG4gICAgICAgICAgb3duZXJaIC0gZnogKiBzbG90LmJhY2sgKyByeiAqIHNsb3Quc2lkZSxcbiAgICAgICAgICAtV09STERfSEFMRl9TSVpFICsgMTQsXG4gICAgICAgICAgV09STERfSEFMRl9TSVpFIC0gMTQsXG4gICAgICAgICk7XG5cbiAgICAgICAgY29uc3QgZHggPSBnb2FsWCAtIGVzYy54O1xuICAgICAgICBjb25zdCBkeiA9IGdvYWxaIC0gZXNjLno7XG4gICAgICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeik7XG5cbiAgICAgICAgaWYgKGRpc3QgPiAyLjIpIHtcbiAgICAgICAgICBjb25zdCBkZXNpcmVkWWF3ID0gTWF0aC5hdGFuMigtZHgsIC1keik7XG4gICAgICAgICAgY29uc3QgZGlmZiA9IG5vcm1hbGl6ZUFuZ2xlKGRlc2lyZWRZYXcgLSBlc2MueWF3KTtcbiAgICAgICAgICBlc2MueWF3ID0gbm9ybWFsaXplQW5nbGUoZXNjLnlhdyArIGNsYW1wKGRpZmYgKiAzLjAsIC1TSElQX1RVUk5fU1BFRUQgKiAxLjI1LCBTSElQX1RVUk5fU1BFRUQgKiAxLjI1KSAqIGR0KTtcblxuICAgICAgICAgIGNvbnN0IG1heENhdGNodXAgPSBNYXRoLm1heChTSElQX0JBU0VfU1BFRUQgKiAxLjE1LCBNYXRoLmFicyhvd25lclNwZWVkKSAqIDEuMTggKyAzLjUpO1xuICAgICAgICAgIGNvbnN0IHRhcmdldFNwZCA9IGRpc3QgPiAxNCA/IG1heENhdGNodXAgOiBNYXRoLm1pbihtYXhDYXRjaHVwLCBkaXN0ICogMS4xNSArIE1hdGguYWJzKG93bmVyU3BlZWQpICogMC41NSk7XG4gICAgICAgICAgZXNjLnNwZWVkICs9ICh0YXJnZXRTcGQgLSBlc2Muc3BlZWQpICogTWF0aC5taW4oMSwgZHQgKiA0LjUpO1xuICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgIC8vIE1hdGNoIG93bmVyJ3MgaGVhZGluZyB3aGVuIHNldHRsZWQgaW4gZm9ybWF0aW9uXG4gICAgICAgICAgY29uc3QgZGlmZiA9IG5vcm1hbGl6ZUFuZ2xlKG93bmVyWWF3IC0gZXNjLnlhdyk7XG4gICAgICAgICAgZXNjLnlhdyA9IG5vcm1hbGl6ZUFuZ2xlKGVzYy55YXcgKyBjbGFtcChkaWZmICogMi41LCAtU0hJUF9UVVJOX1NQRUVELCBTSElQX1RVUk5fU1BFRUQpICogZHQpO1xuICAgICAgICAgIGVzYy5zcGVlZCArPSAoTWF0aC5tYXgoMCwgb3duZXJTcGVlZCAqIDAuOSkgLSBlc2Muc3BlZWQpICogTWF0aC5taW4oMSwgZHQgKiA0LjApO1xuICAgICAgICB9XG5cbiAgICAgICAgY29uc3QgZWZ4ID0gLU1hdGguc2luKGVzYy55YXcpO1xuICAgICAgICBjb25zdCBlZnogPSAtTWF0aC5jb3MoZXNjLnlhdyk7XG4gICAgICAgIGVzYy54ID0gY2xhbXAoZXNjLnggKyBlZnggKiBlc2Muc3BlZWQgKiBkdCwgLVdPUkxEX0hBTEZfU0laRSArIDEyLCBXT1JMRF9IQUxGX1NJWkUgLSAxMik7XG4gICAgICAgIGVzYy56ID0gY2xhbXAoZXNjLnogKyBlZnogKiBlc2Muc3BlZWQgKiBkdCwgLVdPUkxEX0hBTEZfU0laRSArIDEyLCBXT1JMRF9IQUxGX1NJWkUgLSAxMik7XG5cbiAgICAgICAgLy8gU29mdCBzZXBhcmF0aW9uIGZyb20gb3duZXIgc2hpcCBzbyBlc2NvcnRzIG5ldmVyIG92ZXJsYXAgY2FwdGFpblxuICAgICAgICBjb25zdCBkT3duID0gZGlzdDJEKGVzYy54LCBlc2Mueiwgb3duZXJYLCBvd25lclopO1xuICAgICAgICBpZiAoZE93biA8IDYuNCAmJiBkT3duID4gMC4wMDEpIHtcbiAgICAgICAgICBjb25zdCBwdXNoID0gKDYuNCAtIGRPd24pICogMC43O1xuICAgICAgICAgIGVzYy54ICs9ICgoZXNjLnggLSBvd25lclgpIC8gZE93bikgKiBwdXNoO1xuICAgICAgICAgIGVzYy56ICs9ICgoZXNjLnogLSBvd25lclopIC8gZE93bikgKiBwdXNoO1xuICAgICAgICB9XG4gICAgICB9IGVsc2Uge1xuICAgICAgICAvLyBBSSBjYXB0YWluIGlzIHRlbXBvcmFyaWx5IHJlc3Bhd25pbmcgXHUyMDE0IGVzY29ydCBzbG93cyB0byBob2xkIHN0YXRpb25cbiAgICAgICAgZXNjLnNwZWVkICs9ICgwIC0gZXNjLnNwZWVkKSAqIE1hdGgubWluKDEsIGR0ICogMi41KTtcbiAgICAgIH1cblxuICAgICAgLy8gS2VlcCBlc2NvcnRzIGNsZWFyIG9mIGlzbGFuZHNcbiAgICAgIGZvciAoY29uc3QgaXNsIG9mIHRoaXMuaXNsYW5kcykge1xuICAgICAgICBjb25zdCBpeCA9IGVzYy54IC0gaXNsLng7XG4gICAgICAgIGNvbnN0IGl6ID0gZXNjLnogLSBpc2wuejtcbiAgICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QoaXgsIGl6KTtcbiAgICAgICAgY29uc3QgbWluRCA9IGlzbC5yYWRpdXMgKyAyLjg7XG4gICAgICAgIGlmIChkIDwgbWluRCAmJiBkID4gMC4wMDEpIHtcbiAgICAgICAgICBlc2MueCA9IGlzbC54ICsgKGl4IC8gZCkgKiBtaW5EO1xuICAgICAgICAgIGVzYy56ID0gaXNsLnogKyAoaXogLyBkKSAqIG1pbkQ7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICAgIGZvciAoY29uc3QgdGkgb2YgdGhpcy50cmVhc3VyZUlzbGFuZHMpIHtcbiAgICAgICAgY29uc3QgaXggPSBlc2MueCAtIHRpLng7XG4gICAgICAgIGNvbnN0IGl6ID0gZXNjLnogLSB0aS56O1xuICAgICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChpeCwgaXopO1xuICAgICAgICBjb25zdCBtaW5EID0gdGkucmFkaXVzICsgMi42O1xuICAgICAgICBpZiAoZCA8IG1pbkQgJiYgZCA+IDAuMDAxKSB7XG4gICAgICAgICAgZXNjLnggPSB0aS54ICsgKGl4IC8gZCkgKiBtaW5EO1xuICAgICAgICAgIGVzYy56ID0gdGkueiArIChpeiAvIGQpICogbWluRDtcbiAgICAgICAgfVxuICAgICAgfVxuXG4gICAgICAvLyBTdXBwb3J0aW5nIGJyb2Fkc2lkZSBmaXJlICh3b3JrcyBmb3IgYm90aCBQbGF5ZXIgZXNjb3J0cyBhbmQgQUkgQ2FwdGFpbiBlc2NvcnRzISlcbiAgICAgIGlmIChlc2MuY2Fubm9uQ29vbGRvd24gPD0gMCAmJiBvd25lckFjdGl2ZSkge1xuICAgICAgICBjb25zdCBlc2NvcnRSYW5nZSA9IENBTk5PTl9SQU5HRSAqIDAuOTI7XG5cbiAgICAgICAgaWYgKHBsYXllck93bmVyKSB7XG4gICAgICAgICAgY29uc3QgY2Fubm9uTXVsdCA9IHRoaXMuaGFzQXJ0aWZhY3QocGxheWVyT3duZXIsICdrcmFrZW5fY2Fubm9uJykgPyAxLjI1IDogMS4wO1xuICAgICAgICAgIGNvbnN0IGRtZyA9IE1hdGgucm91bmQoOSAqIGNhbm5vbk11bHQpO1xuXG4gICAgICAgICAgLy8gMS4gRmlyZSBhdCBvd25lcidzIGxvY2tlZCB0YXJnZXQgaWYgaW4gcmFuZ2VcbiAgICAgICAgICBjb25zdCBsb2NrZWQgPSB0aGlzLmdldExvY2tlZFRhcmdldEluZm8ocGxheWVyT3duZXIpO1xuICAgICAgICAgIGlmIChsb2NrZWQgJiYgZGlzdDJEKGVzYy54LCBlc2MueiwgbG9ja2VkLngsIGxvY2tlZC56KSA8PSBlc2NvcnRSYW5nZSkge1xuICAgICAgICAgICAgZXNjLmNhbm5vbkNvb2xkb3duID0gRVNDT1JUX0NBTk5PTl9DT09MRE9XTjtcbiAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2Fubm9uJywgeDogZXNjLngsIHo6IGVzYy56LCB0eDogbG9ja2VkLngsIHR6OiBsb2NrZWQueiwgcGxheWVySWQ6IHBsYXllck93bmVyLmlkIH0pO1xuICAgICAgICAgICAgaWYgKGxvY2tlZC5vd25lcklkID09PSAwIHx8IGxvY2tlZC5vd25lcklkID09PSAxKSB7XG4gICAgICAgICAgICAgIGNvbnN0IHJpdmFsID0gdGhpcy5wbGF5ZXJzW2xvY2tlZC5vd25lcklkXTtcbiAgICAgICAgICAgICAgcml2YWwuaHAgPSBNYXRoLm1heCgwLCByaXZhbC5ocCAtIGRtZyk7XG4gICAgICAgICAgICAgIHJpdmFsLnNoYWtlID0gTWF0aC5tYXgocml2YWwuc2hha2UsIDAuMzUpO1xuICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbl9oaXQnLCB4OiByaXZhbC54LCB6OiByaXZhbC56LCBwbGF5ZXJJZDogcml2YWwuaWQgfSk7XG4gICAgICAgICAgICAgIGlmIChyaXZhbC5ocCA8PSAwKSB0aGlzLmhhbmRsZVNoaXBTdW5rKHJpdmFsLCBwbGF5ZXJPd25lcik7XG4gICAgICAgICAgICB9IGVsc2Uge1xuICAgICAgICAgICAgICBjb25zdCBhaSA9IHRoaXMuYWlDYXB0YWluc1tsb2NrZWQub3duZXJJZCAtIDJdO1xuICAgICAgICAgICAgICBpZiAoYWkgJiYgYWkucmVzcGF3blRpbWVyIDw9IDApIHtcbiAgICAgICAgICAgICAgICBhaS5ocCA9IE1hdGgubWF4KDAsIGFpLmhwIC0gZG1nKTtcbiAgICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbl9oaXQnLCB4OiBhaS54LCB6OiBhaS56LCBwbGF5ZXJJZDogcGxheWVyT3duZXIuaWQgfSk7XG4gICAgICAgICAgICAgICAgaWYgKGFpLmhwIDw9IDApIHRoaXMuaGFuZGxlQUlTdW5rKGFpLCBwbGF5ZXJPd25lcik7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnRpbnVlO1xuICAgICAgICAgIH1cblxuICAgICAgICAgIC8vIDIuIEZpcmUgYXQgbmVhcmVzdCBhY3RpdmUgQUkgaW4gcmFuZ2VcbiAgICAgICAgICBjb25zdCBuZWFyQUkgPSB0aGlzLm5lYXJlc3RBSShlc2MueCwgZXNjLnosIGVzY29ydFJhbmdlKTtcbiAgICAgICAgICBpZiAobmVhckFJKSB7XG4gICAgICAgICAgICBlc2MuY2Fubm9uQ29vbGRvd24gPSBFU0NPUlRfQ0FOTk9OX0NPT0xET1dOO1xuICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub24nLCB4OiBlc2MueCwgejogZXNjLnosIHR4OiBuZWFyQUkueCwgdHo6IG5lYXJBSS56LCBwbGF5ZXJJZDogcGxheWVyT3duZXIuaWQgfSk7XG4gICAgICAgICAgICBuZWFyQUkuaHAgPSBNYXRoLm1heCgwLCBuZWFyQUkuaHAgLSBkbWcpO1xuICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub25faGl0JywgeDogbmVhckFJLngsIHo6IG5lYXJBSS56LCBwbGF5ZXJJZDogcGxheWVyT3duZXIuaWQgfSk7XG4gICAgICAgICAgICBpZiAobmVhckFJLmhwIDw9IDApIHRoaXMuaGFuZGxlQUlTdW5rKG5lYXJBSSwgcGxheWVyT3duZXIpO1xuICAgICAgICAgICAgY29udGludWU7XG4gICAgICAgICAgfVxuXG4gICAgICAgICAgLy8gMy4gRmlyZSBhdCBuZWFyYnkgc2VhIG1vbnN0ZXJcbiAgICAgICAgICBmb3IgKGNvbnN0IG0gb2YgdGhpcy5tb25zdGVycykge1xuICAgICAgICAgICAgaWYgKG0uaHAgPiAwICYmIGRpc3QyRChlc2MueCwgZXNjLnosIG0ueCwgbS56KSA8PSBlc2NvcnRSYW5nZSkge1xuICAgICAgICAgICAgICBlc2MuY2Fubm9uQ29vbGRvd24gPSBFU0NPUlRfQ0FOTk9OX0NPT0xET1dOO1xuICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbicsIHg6IGVzYy54LCB6OiBlc2MueiwgdHg6IG0ueCwgdHo6IG0ueiwgcGxheWVySWQ6IHBsYXllck93bmVyLmlkIH0pO1xuICAgICAgICAgICAgICBtLmhwIC09IGRtZyArIDQ7XG4gICAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2Fubm9uX2hpdCcsIHg6IG0ueCwgejogbS56LCBwbGF5ZXJJZDogcGxheWVyT3duZXIuaWQgfSk7XG4gICAgICAgICAgICAgIGlmIChtLmhwIDw9IDApIHtcbiAgICAgICAgICAgICAgICBtLmhwID0gMDtcbiAgICAgICAgICAgICAgICBtLnJlc3Bhd25UaW1lciA9IDI4O1xuICAgICAgICAgICAgICAgIHBsYXllck93bmVyLm1vbnN0ZXJzRGVmZWF0ZWQrKztcbiAgICAgICAgICAgICAgICBwbGF5ZXJPd25lci5mb29kICs9IDg7XG4gICAgICAgICAgICAgICAgcGxheWVyT3duZXIuc3VwcGxpZXMgKz0gMjA7XG4gICAgICAgICAgICAgICAgcGxheWVyT3duZXIuZ29sZCArPSAzNTtcbiAgICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBtLngsIHo6IG0ueiwgcGxheWVySWQ6IHBsYXllck93bmVyLmlkIH0pO1xuICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIGJyZWFrO1xuICAgICAgICAgICAgfVxuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIGlmIChhaU93bmVyKSB7XG4gICAgICAgICAgY29uc3QgZG1nID0gTWF0aC5yb3VuZCg3ICsgYWlPd25lci5za2lsbCAqIDIuMik7XG4gICAgICAgICAgbGV0IHRhcmdldE93bmVyOiBPd25lcklkID0gLTE7XG4gICAgICAgICAgbGV0IHRhcmdldFggPSAwO1xuICAgICAgICAgIGxldCB0YXJnZXRaID0gMDtcblxuICAgICAgICAgIC8vIDEuIFByaW9yaXRpemUgQUkgY2FwdGFpbidzIGN1cnJlbnQgc2hpcCB0YXJnZXQgaWYgaW4gcmFuZ2VcbiAgICAgICAgICBpZiAoYWlPd25lci50YXJnZXRUeXBlID09PSAnc2hpcCcgJiYgYWlPd25lci50YXJnZXRJZCAhPT0gYWlPd25lci5vd25lcklkKSB7XG4gICAgICAgICAgICBjb25zdCBpbmZvID0gdGhpcy5nZXRTaGlwVGFyZ2V0SW5mbyhhaU93bmVyLnRhcmdldElkKTtcbiAgICAgICAgICAgIGlmIChpbmZvICYmIGRpc3QyRChlc2MueCwgZXNjLnosIGluZm8ueCwgaW5mby56KSA8PSBlc2NvcnRSYW5nZSkge1xuICAgICAgICAgICAgICB0YXJnZXRPd25lciA9IGFpT3duZXIudGFyZ2V0SWQ7XG4gICAgICAgICAgICAgIHRhcmdldFggPSBpbmZvLng7XG4gICAgICAgICAgICAgIHRhcmdldFogPSBpbmZvLno7XG4gICAgICAgICAgICB9XG4gICAgICAgICAgfVxuXG4gICAgICAgICAgLy8gMi4gT3RoZXJ3aXNlIGZpbmQgbmVhcmVzdCBlbmVteSBzaGlwIChvdGhlciBBSSBvciBhY3RpdmUgcGxheWVyKSBpbiByYW5nZVxuICAgICAgICAgIGlmICh0YXJnZXRPd25lciA9PT0gLTEpIHtcbiAgICAgICAgICAgIGxldCBiZXN0RCA9IGVzY29ydFJhbmdlO1xuICAgICAgICAgICAgZm9yIChsZXQgcGkgPSAwOyBwaSA8IHRoaXMucGxheWVyQ291bnQ7IHBpKyspIHtcbiAgICAgICAgICAgICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1twaV07XG4gICAgICAgICAgICAgIGNvbnN0IGQgPSBkaXN0MkQoZXNjLngsIGVzYy56LCBwLngsIHAueik7XG4gICAgICAgICAgICAgIGlmIChkIDw9IGJlc3REKSB7XG4gICAgICAgICAgICAgICAgYmVzdEQgPSBkO1xuICAgICAgICAgICAgICAgIHRhcmdldE93bmVyID0gcC5pZDtcbiAgICAgICAgICAgICAgICB0YXJnZXRYID0gcC54O1xuICAgICAgICAgICAgICAgIHRhcmdldFogPSBwLno7XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICAgIGNvbnN0IG5lYXJPdGhlckFJID0gdGhpcy5uZWFyZXN0QUkoZXNjLngsIGVzYy56LCBiZXN0RCwgYWlPd25lci5vd25lcklkKTtcbiAgICAgICAgICAgIGlmIChuZWFyT3RoZXJBSSkge1xuICAgICAgICAgICAgICB0YXJnZXRPd25lciA9IG5lYXJPdGhlckFJLm93bmVySWQ7XG4gICAgICAgICAgICAgIHRhcmdldFggPSBuZWFyT3RoZXJBSS54O1xuICAgICAgICAgICAgICB0YXJnZXRaID0gbmVhck90aGVyQUkuejtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG5cbiAgICAgICAgICBpZiAodGFyZ2V0T3duZXIgIT09IC0xKSB7XG4gICAgICAgICAgICBlc2MuY2Fubm9uQ29vbGRvd24gPSBFU0NPUlRfQ0FOTk9OX0NPT0xET1dOICsgMC41O1xuICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjYW5ub24nLCB4OiBlc2MueCwgejogZXNjLnosIHR4OiB0YXJnZXRYLCB0ejogdGFyZ2V0WiB9KTtcbiAgICAgICAgICAgIGlmICh0YXJnZXRPd25lciA9PT0gMCB8fCB0YXJnZXRPd25lciA9PT0gMSkge1xuICAgICAgICAgICAgICBjb25zdCB0cCA9IHRoaXMucGxheWVyc1t0YXJnZXRPd25lcl07XG4gICAgICAgICAgICAgIGlmICh0cC5zaW5raW5nKSBjb250aW51ZTtcbiAgICAgICAgICAgICAgdHAuaHAgPSBNYXRoLm1heCgwLCB0cC5ocCAtIGRtZyk7XG4gICAgICAgICAgICAgIHRwLnNoYWtlID0gTWF0aC5tYXgodHAuc2hha2UsIDAuMzUpO1xuICAgICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2Nhbm5vbl9oaXQnLCB4OiB0cC54LCB6OiB0cC56LCBwbGF5ZXJJZDogdHAuaWQgfSk7XG4gICAgICAgICAgICAgIGlmICh0cC5ocCA8PSAwKSB7XG4gICAgICAgICAgICAgICAgY29uc3QgdG9va1NoaXAgPSB0aGlzLmNhcHR1cmVQbGF5ZXJTaGlwRm9yQUkoYWlPd25lciwgdHApO1xuICAgICAgICAgICAgICAgIGNvbnN0IHJlc3Bhd24gPSB0aGlzLmZpbmRSZXNwYXduTG9jYXRpb24oXG4gICAgICAgICAgICAgICAgICB0cC5pZCxcbiAgICAgICAgICAgICAgICAgIHRwLngsXG4gICAgICAgICAgICAgICAgICB0cC56LFxuICAgICAgICAgICAgICAgICAgUExBWUVSX1NUQVJUX1hbdHAuaWRdLFxuICAgICAgICAgICAgICAgICAgdHAuaWQgPT09IDAgPyA0IDogLTQsXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgICAgICB0aGlzLnN0YXJ0UGxheWVyU2lua2luZyhcbiAgICAgICAgICAgICAgICAgIHRwLFxuICAgICAgICAgICAgICAgICAgcmVzcGF3bi54LFxuICAgICAgICAgICAgICAgICAgcmVzcGF3bi56LFxuICAgICAgICAgICAgICAgICAgTWF0aC5mbG9vcih0cC5tYXhIcCAqIDAuNjUpLFxuICAgICAgICAgICAgICAgICAgTWF0aC5tYXgoMiwgdHAuY3JldyAtIDEpLFxuICAgICAgICAgICAgICAgICAgZmFsc2UsXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgICAgICBjb25zdCBjYXB0dXJlTm90ZSA9IHRvb2tTaGlwID8gYCAke2FpT3duZXIubmFtZX0gY2xhaW1lZCBhbiBlc2NvcnQhYCA6ICcnO1xuICAgICAgICAgICAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgICAgICAgICAgICB0cCxcbiAgICAgICAgICAgICAgICAgIHJlc3Bhd24uaXNsYW5kTmFtZVxuICAgICAgICAgICAgICAgICAgICA/IGBTdW5rIGJ5ICR7YWlPd25lci5uYW1lfSdzIGVzY29ydCEgUmVncm91cGluZyBhdCAke3Jlc3Bhd24uaXNsYW5kTmFtZX0uLi4ke2NhcHR1cmVOb3RlfWBcbiAgICAgICAgICAgICAgICAgICAgOiBgU3VuayBieSAke2FpT3duZXIubmFtZX0ncyBlc2NvcnQhIFJldHVybmluZyB0byBiYXNlLi4uJHtjYXB0dXJlTm90ZX1gLFxuICAgICAgICAgICAgICAgICAgJ2RhbmdlcicsXG4gICAgICAgICAgICAgICAgICAzLjgsXG4gICAgICAgICAgICAgICAgKTtcbiAgICAgICAgICAgICAgfVxuICAgICAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAgICAgY29uc3Qgb3RoZXJBSSA9IHRoaXMuYWlDYXB0YWluc1t0YXJnZXRPd25lciAtIDJdO1xuICAgICAgICAgICAgICBpZiAob3RoZXJBSSAmJiBvdGhlckFJLnJlc3Bhd25UaW1lciA8PSAwKSB7XG4gICAgICAgICAgICAgICAgb3RoZXJBSS5ocCA9IE1hdGgubWF4KDAsIG90aGVyQUkuaHAgLSBkbWcpO1xuICAgICAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnY2Fubm9uX2hpdCcsIHg6IG90aGVyQUkueCwgejogb3RoZXJBSS56IH0pO1xuICAgICAgICAgICAgICAgIGlmIChvdGhlckFJLmhwIDw9IDApIHtcbiAgICAgICAgICAgICAgICAgIGNvbnN0IHRvb2tTaGlwID0gdGhpcy5jYXB0dXJlU2hpcEZvck93bmVyKFxuICAgICAgICAgICAgICAgICAgICBhaU93bmVyLm93bmVySWQsXG4gICAgICAgICAgICAgICAgICAgIG90aGVyQUkubmFtZSxcbiAgICAgICAgICAgICAgICAgICAgb3RoZXJBSS54LFxuICAgICAgICAgICAgICAgICAgICBvdGhlckFJLnosXG4gICAgICAgICAgICAgICAgICAgIG90aGVyQUkueWF3LFxuICAgICAgICAgICAgICAgICAgICBhaU93bmVyLnNwZWVkLFxuICAgICAgICAgICAgICAgICAgICBvdGhlckFJLndhdmVIZWF2ZSxcbiAgICAgICAgICAgICAgICAgICAgb3RoZXJBSS53YXZlUGl0Y2gsXG4gICAgICAgICAgICAgICAgICAgIG90aGVyQUkud2F2ZVJvbGwsXG4gICAgICAgICAgICAgICAgICApO1xuICAgICAgICAgICAgICAgICAgdGhpcy5oYW5kbGVBSVN1bmsob3RoZXJBSSwgbnVsbCwgdG9va1NoaXApO1xuICAgICAgICAgICAgICAgICAgYWlPd25lci5jcmV3ID0gTWF0aC5taW4oYWlPd25lci5tYXhDcmV3LCBhaU93bmVyLmNyZXcgKyAyKTtcbiAgICAgICAgICAgICAgICAgIGFpT3duZXIuZ29sZCArPSAzNTtcbiAgICAgICAgICAgICAgICB9XG4gICAgICAgICAgICAgIH1cbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTb2Z0IHNlcGFyYXRpb24gYmV0d2VlbiBlc2NvcnQgc2hpcHNcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuZXNjb3J0cy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgYSA9IHRoaXMuZXNjb3J0c1tpXTtcbiAgICAgIGlmIChhLmhwIDw9IDApIGNvbnRpbnVlO1xuICAgICAgZm9yIChsZXQgaiA9IGkgKyAxOyBqIDwgdGhpcy5lc2NvcnRzLmxlbmd0aDsgaisrKSB7XG4gICAgICAgIGNvbnN0IGIgPSB0aGlzLmVzY29ydHNbal07XG4gICAgICAgIGlmIChiLmhwIDw9IDApIGNvbnRpbnVlO1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKGEueCwgYS56LCBiLngsIGIueik7XG4gICAgICAgIGlmIChkIDwgNS42ICYmIGQgPiAwLjAwMSkge1xuICAgICAgICAgIGNvbnN0IHB1c2ggPSAoNS42IC0gZCkgKiAwLjU7XG4gICAgICAgICAgY29uc3QgbnggPSAoYS54IC0gYi54KSAvIGQ7XG4gICAgICAgICAgY29uc3QgbnogPSAoYS56IC0gYi56KSAvIGQ7XG4gICAgICAgICAgYS54ICs9IG54ICogcHVzaDtcbiAgICAgICAgICBhLnogKz0gbnogKiBwdXNoO1xuICAgICAgICAgIGIueCAtPSBueCAqIHB1c2g7XG4gICAgICAgICAgYi56IC09IG56ICogcHVzaDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHB1YmxpYyBzdGVwKGR0OiBudW1iZXIsIGlucHV0czogW1BsYXllcklucHV0LCBQbGF5ZXJJbnB1dF0pOiB2b2lkIHtcbiAgICBpZiAodGhpcy5zY3JlZW4gIT09ICdwbGF5aW5nJykgcmV0dXJuO1xuXG4gICAgdGhpcy5lbGFwc2VkICs9IGR0O1xuICAgIHRoaXMudGltZVJlbWFpbmluZyA9IE1hdGgubWF4KDAsIHRoaXMudGltZVJlbWFpbmluZyAtIGR0KTtcbiAgICBpZiAodGhpcy50aW1lUmVtYWluaW5nIDw9IDApIHtcbiAgICAgIHRoaXMuZmluaXNoQnlUaW1lcigpO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIC8vIDAuIFVwZGF0ZSBkeW5hbWljIHN0b3JtIHpvbmVzICYgcGVyaW9kaWMgb2NlYW4gc3dlbGxzXG4gICAgdGhpcy51cGRhdGVTdG9ybXMoZHQpO1xuXG4gICAgLy8gMS4gVXBkYXRlIGFjdGl2ZSBwbGF5ZXJzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLnBsYXllckNvdW50OyBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbaSBhcyAwIHwgMV07XG4gICAgICBjb25zdCBpbnAgPSBpbnB1dHNbaSBhcyAwIHwgMV07XG4gICAgICB0aGlzLnVwZGF0ZVBsYXllcihwLCBpbnAsIGR0KTtcbiAgICB9XG5cbiAgICAvLyAxLjUuIFVwZGF0ZSBBSSBSaXZhbCBDYXB0YWluc1xuICAgIGZvciAoY29uc3QgYWkgb2YgdGhpcy5haUNhcHRhaW5zKSB7XG4gICAgICB0aGlzLnVwZGF0ZUFJQ2FwdGFpbihhaSwgZHQpO1xuICAgIH1cblxuICAgIC8vIDEuNzUuIFVwZGF0ZSBDYXB0dXJlZCBFc2NvcnQgU2hpcHMgJiBTaW5raW5nIFNoaXAgQW5pbWF0aW9uc1xuICAgIHRoaXMudXBkYXRlRXNjb3J0cyhkdCk7XG4gICAgdGhpcy51cGRhdGVTaW5raW5nU2hpcHMoZHQpO1xuXG4gICAgLy8gMi4gU2hpcC10by1zaGlwIHNvZnQgc2VwYXJhdGlvbiAoYWN0aXZlIHBsYXllcnMgJiBBSSBjYXB0YWlucylcbiAgICBpZiAodGhpcy5wbGF5ZXJDb3VudCA9PT0gMikge1xuICAgICAgY29uc3QgcDAgPSB0aGlzLnBsYXllcnNbMF07XG4gICAgICBjb25zdCBwMSA9IHRoaXMucGxheWVyc1sxXTtcbiAgICAgIGNvbnN0IGRTaGlwcyA9IGRpc3QyRChwMC54LCBwMC56LCBwMS54LCBwMS56KTtcbiAgICAgIGlmIChkU2hpcHMgPCA2LjQgJiYgZFNoaXBzID4gMC4wMDEpIHtcbiAgICAgICAgY29uc3QgcHVzaCA9ICg2LjQgLSBkU2hpcHMpICogMC41O1xuICAgICAgICBjb25zdCBueCA9IChwMC54IC0gcDEueCkgLyBkU2hpcHM7XG4gICAgICAgIGNvbnN0IG56ID0gKHAwLnogLSBwMS56KSAvIGRTaGlwcztcbiAgICAgICAgcDAueCArPSBueCAqIHB1c2g7XG4gICAgICAgIHAwLnogKz0gbnogKiBwdXNoO1xuICAgICAgICBwMS54IC09IG54ICogcHVzaDtcbiAgICAgICAgcDEueiAtPSBueiAqIHB1c2g7XG4gICAgICB9XG4gICAgfVxuICAgIGZvciAobGV0IGEgPSAwOyBhIDwgdGhpcy5haUNhcHRhaW5zLmxlbmd0aDsgYSsrKSB7XG4gICAgICBjb25zdCBhaSA9IHRoaXMuYWlDYXB0YWluc1thXTtcbiAgICAgIGlmIChhaS5yZXNwYXduVGltZXIgPiAwKSBjb250aW51ZTtcbiAgICAgIGZvciAobGV0IHBpID0gMDsgcGkgPCB0aGlzLnBsYXllckNvdW50OyBwaSsrKSB7XG4gICAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbcGldO1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKHAueCwgcC56LCBhaS54LCBhaS56KTtcbiAgICAgICAgaWYgKGQgPCA2LjIgJiYgZCA+IDAuMDAxKSB7XG4gICAgICAgICAgY29uc3QgcHVzaCA9ICg2LjIgLSBkKSAqIDAuNTtcbiAgICAgICAgICBjb25zdCBueCA9IChwLnggLSBhaS54KSAvIGQ7XG4gICAgICAgICAgY29uc3QgbnogPSAocC56IC0gYWkueikgLyBkO1xuICAgICAgICAgIHAueCArPSBueCAqIHB1c2g7XG4gICAgICAgICAgcC56ICs9IG56ICogcHVzaDtcbiAgICAgICAgICBhaS54IC09IG54ICogcHVzaDtcbiAgICAgICAgICBhaS56IC09IG56ICogcHVzaDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgZm9yIChsZXQgYiA9IGEgKyAxOyBiIDwgdGhpcy5haUNhcHRhaW5zLmxlbmd0aDsgYisrKSB7XG4gICAgICAgIGNvbnN0IG90aGVyID0gdGhpcy5haUNhcHRhaW5zW2JdO1xuICAgICAgICBpZiAob3RoZXIucmVzcGF3blRpbWVyID4gMCkgY29udGludWU7XG4gICAgICAgIGNvbnN0IGQgPSBkaXN0MkQoYWkueCwgYWkueiwgb3RoZXIueCwgb3RoZXIueik7XG4gICAgICAgIGlmIChkIDwgNi4yICYmIGQgPiAwLjAwMSkge1xuICAgICAgICAgIGNvbnN0IHB1c2ggPSAoNi4yIC0gZCkgKiAwLjU7XG4gICAgICAgICAgY29uc3QgbnggPSAoYWkueCAtIG90aGVyLngpIC8gZDtcbiAgICAgICAgICBjb25zdCBueiA9IChhaS56IC0gb3RoZXIueikgLyBkO1xuICAgICAgICAgIGFpLnggKz0gbnggKiBwdXNoO1xuICAgICAgICAgIGFpLnogKz0gbnogKiBwdXNoO1xuICAgICAgICAgIG90aGVyLnggLT0gbnggKiBwdXNoO1xuICAgICAgICAgIG90aGVyLnogLT0gbnogKiBwdXNoO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gMy4gVXBkYXRlIGlzbGFuZHMgKHByb2R1Y3Rpb24gJiBhY3RpdmUgcmFpZHMpXG4gICAgZm9yIChjb25zdCBpc2wgb2YgdGhpcy5pc2xhbmRzKSB7XG4gICAgICB0aGlzLnVwZGF0ZUlzbGFuZChpc2wsIGR0KTtcbiAgICB9XG5cbiAgICAvLyAzLjUuIFByb3hpbWl0eSBkaXNjb3ZlcnkgZm9yIEhpZGRlbiBUcmVhc3VyZSBJc2xhbmRzXG4gICAgZm9yIChjb25zdCB0aSBvZiB0aGlzLnRyZWFzdXJlSXNsYW5kcykge1xuICAgICAgaWYgKHRpLmRpc2NvdmVyZWQpIGNvbnRpbnVlO1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLnBsYXllckNvdW50OyBpKyspIHtcbiAgICAgICAgY29uc3QgcCA9IHRoaXMucGxheWVyc1tpIGFzIDAgfCAxXTtcbiAgICAgICAgaWYgKGRpc3QyRChwLngsIHAueiwgdGkueCwgdGkueikgPD0gVFJFQVNVUkVfRElTQ09WRVJZX1JBRElVUykge1xuICAgICAgICAgIHRpLmRpc2NvdmVyZWQgPSB0cnVlO1xuICAgICAgICAgIHRpLmRpc2NvdmVyZWRCeSA9IHAuaWQ7XG4gICAgICAgICAgcC5zaGFrZSA9IE1hdGgubWF4KHAuc2hha2UsIDAuMzIpO1xuICAgICAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgICAgICBwLFxuICAgICAgICAgICAgYEhpZGRlbiBUcmVhc3VyZSBJc2xhbmQgRGlzY292ZXJlZCEgKCR7dGkubmFtZX0pIFx1MjAxNCBEb2NrIHRvIGNsYWltIHRyZWFzdXJlIWAsXG4gICAgICAgICAgICAnaW5mbycsXG4gICAgICAgICAgICA0LjIsXG4gICAgICAgICAgKTtcbiAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHtcbiAgICAgICAgICAgIHR5cGU6ICd0cmVhc3VyZV9kaXNjb3ZlcicsXG4gICAgICAgICAgICB4OiB0aS54LFxuICAgICAgICAgICAgejogdGkueixcbiAgICAgICAgICAgIHBsYXllcklkOiBwLmlkLFxuICAgICAgICAgICAgbGFiZWw6ICdIaWRkZW4gVHJlYXN1cmUgSXNsYW5kIERpc2NvdmVyZWQhJyxcbiAgICAgICAgICB9KTtcbiAgICAgICAgICBicmVhaztcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDQuIFVwZGF0ZSBzZWEgbW9uc3RlcnNcbiAgICBmb3IgKGNvbnN0IG0gb2YgdGhpcy5tb25zdGVycykge1xuICAgICAgdGhpcy51cGRhdGVNb25zdGVyKG0sIGR0KTtcbiAgICB9XG5cbiAgICAvLyA0LjUuIFVwZGF0ZSByb2FtaW5nIHBlYWNlZnVsIE1lcmNoYW50IFNoaXBzICYgc29mdC1zZXBhcmF0ZSBmcm9tIGFjdGl2ZSBwbGF5ZXIgc2hpcHNcbiAgICBmb3IgKGNvbnN0IG1zIG9mIHRoaXMubWVyY2hhbnRzKSB7XG4gICAgICB0aGlzLnVwZGF0ZU1lcmNoYW50KG1zLCBkdCk7XG4gICAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMucGxheWVyQ291bnQ7IGkrKykge1xuICAgICAgICBjb25zdCBwID0gdGhpcy5wbGF5ZXJzW2kgYXMgMCB8IDFdO1xuICAgICAgICBjb25zdCBkID0gZGlzdDJEKHAueCwgcC56LCBtcy54LCBtcy56KTtcbiAgICAgICAgaWYgKGQgPCA2LjAgJiYgZCA+IDAuMDAxKSB7XG4gICAgICAgICAgY29uc3QgcHVzaCA9ICg2LjAgLSBkKSAqIDAuNjtcbiAgICAgICAgICBwLnggKz0gKChwLnggLSBtcy54KSAvIGQpICogcHVzaDtcbiAgICAgICAgICBwLnogKz0gKChwLnogLSBtcy56KSAvIGQpICogcHVzaDtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cblxuICAgIC8vIDUuIFVwZGF0ZSBjb250ZXh0IHByb21wdHNcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMucGxheWVyQ291bnQ7IGkrKykge1xuICAgICAgdGhpcy51cGRhdGVDb250ZXh0UHJvbXB0KHRoaXMucGxheWVyc1tpIGFzIDAgfCAxXSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSB1cGRhdGVTdG9ybXMoZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIC8vIFBlcmlvZGljIHN0cm9uZyBvY2VhbiBzd2VsbHMgcm9sbCBhY3Jvc3MgdGhlIHNlYSBldmVyeSB+MzZzIChjYWxtIHN0YXJ0LCB0aGVuIDE0cyBzd2VsbCB3YXZlKVxuICAgIGNvbnN0IHN3ZWxsQ3ljbGUgPSAodGhpcy5lbGFwc2VkICUgMzYpIC8gMzY7XG4gICAgdGhpcy5zd2VsbEludGVuc2l0eSA9XG4gICAgICBzd2VsbEN5Y2xlID49IDAuNTUgJiYgc3dlbGxDeWNsZSA8PSAwLjk1XG4gICAgICAgID8gY2xhbXAoTWF0aC5zaW4oKChzd2VsbEN5Y2xlIC0gMC41NSkgLyAwLjQpICogTWF0aC5QSSkgKiAwLjkyLCAwLCAxKVxuICAgICAgICA6IDA7XG4gICAgdGhpcy5zd2VsbEFuZ2xlID0gbm9ybWFsaXplQW5nbGUodGhpcy5zd2VsbEFuZ2xlICsgZHQgKiAwLjA0NSk7XG5cbiAgICBmb3IgKGNvbnN0IHMgb2YgdGhpcy5zdG9ybXMpIHtcbiAgICAgIHMub3JiaXRQaGFzZSArPSBzLm9yYml0U3BlZWQgKiBkdDtcbiAgICAgIHMueCA9IGNsYW1wKFxuICAgICAgICBzLm9yYml0Q2VudGVyWCArIE1hdGguY29zKHMub3JiaXRQaGFzZSkgKiBzLm9yYml0UmFkaXVzWCxcbiAgICAgICAgLVdPUkxEX0hBTEZfU0laRSArIHMucmFkaXVzICsgMTAsXG4gICAgICAgIFdPUkxEX0hBTEZfU0laRSAtIHMucmFkaXVzIC0gMTAsXG4gICAgICApO1xuICAgICAgcy56ID0gY2xhbXAoXG4gICAgICAgIHMub3JiaXRDZW50ZXJaICsgTWF0aC5zaW4ocy5vcmJpdFBoYXNlICogMS4xNSkgKiBzLm9yYml0UmFkaXVzWixcbiAgICAgICAgLVdPUkxEX0hBTEZfU0laRSArIHMucmFkaXVzICsgMTAsXG4gICAgICAgIFdPUkxEX0hBTEZfU0laRSAtIHMucmFkaXVzIC0gMTAsXG4gICAgICApO1xuICAgICAgLy8gR3JhZHVhbGx5IHJvdGF0ZSBzdG9ybSB3aW5kIGRpcmVjdGlvbiBmb3IgZHluYW1pYyB0YWN0aWNhbCBjdXJyZW50c1xuICAgICAgcy53aW5kQW5nbGUgPSBub3JtYWxpemVBbmdsZShzLndpbmRBbmdsZSArIGR0ICogMC4wOSk7XG4gICAgICBzLmludGVuc2l0eSA9IDAuNzggKyAwLjIyICogTWF0aC5zaW4odGhpcy5lbGFwc2VkICogMC45ICsgcy5pZCAqIDEuNyk7XG5cbiAgICAgIC8vIFBlcmlvZGljIGxpZ2h0bmluZyBzdHJpa2VzIGluc2lkZSBlYWNoIHN0b3JtIHpvbmVcbiAgICAgIHMubGlnaHRuaW5nRmxhc2ggPSBNYXRoLm1heCgwLCBzLmxpZ2h0bmluZ0ZsYXNoIC0gZHQgKiAzLjgpO1xuICAgICAgcy5saWdodG5pbmdUaW1lciAtPSBkdDtcbiAgICAgIGlmIChzLmxpZ2h0bmluZ1RpbWVyIDw9IDApIHtcbiAgICAgICAgcy5saWdodG5pbmdUaW1lciA9IDMuMiArICgocy5pZCAqIDEuMzcgKyB0aGlzLmVsYXBzZWQgKiAwLjcxKSAlIDMuOCk7XG4gICAgICAgIHMubGlnaHRuaW5nRmxhc2ggPSAxLjA7XG4gICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnbGlnaHRuaW5nJywgeDogcy54LCB6OiBzLnogfSk7XG4gICAgICB9XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNhbXBsZVN0b3JtQXQoXG4gICAgeDogbnVtYmVyLFxuICAgIHo6IG51bWJlcixcbiAgKTogeyBpbnRlbnNpdHk6IG51bWJlcjsgd2luZFg6IG51bWJlcjsgd2luZFo6IG51bWJlcjsgd2luZFN0cmVuZ3RoOiBudW1iZXI7IG5hbWU6IHN0cmluZzsgZmxhc2g6IG51bWJlciB9IHtcbiAgICBsZXQgYmVzdEludGVuc2l0eSA9IDA7XG4gICAgbGV0IHdpbmRYID0gMDtcbiAgICBsZXQgd2luZFogPSAwO1xuICAgIGxldCB3aW5kU3RyZW5ndGggPSAwO1xuICAgIGxldCBuYW1lID0gJyc7XG4gICAgbGV0IGZsYXNoID0gMDtcblxuICAgIGZvciAoY29uc3QgcyBvZiB0aGlzLnN0b3Jtcykge1xuICAgICAgY29uc3QgZHggPSB4IC0gcy54O1xuICAgICAgY29uc3QgZHogPSB6IC0gcy56O1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgIGlmIChkIDwgcy5yYWRpdXMgKiAxLjA4KSB7XG4gICAgICAgIGNvbnN0IGVkZ2UgPSAxIC0gY2xhbXAoKGQgLSBzLnJhZGl1cyAqIDAuMzUpIC8gKHMucmFkaXVzICogMC43MyksIDAsIDEpO1xuICAgICAgICBjb25zdCBlZmYgPSBlZGdlICogcy5pbnRlbnNpdHk7XG4gICAgICAgIGlmIChlZmYgPiBiZXN0SW50ZW5zaXR5KSB7XG4gICAgICAgICAgYmVzdEludGVuc2l0eSA9IGVmZjtcbiAgICAgICAgICBuYW1lID0gcy5uYW1lO1xuICAgICAgICAgIHdpbmRTdHJlbmd0aCA9IHMud2luZFN0cmVuZ3RoO1xuICAgICAgICB9XG4gICAgICAgIC8vIEJsZW5kIHN0b3JtIGRpcmVjdGlvbmFsIHdpbmQgd2l0aCBnZW50bGUgY3ljbG9uaWMgc3dpcmxcbiAgICAgICAgY29uc3Qgc3dpcmxBbmcgPSBNYXRoLmF0YW4yKGR6LCBkeCkgKyBNYXRoLlBJICogMC40NTtcbiAgICAgICAgY29uc3Qgc3ggPSBNYXRoLmNvcyhzLndpbmRBbmdsZSkgKiAwLjc2ICsgTWF0aC5jb3Moc3dpcmxBbmcpICogMC4yNDtcbiAgICAgICAgY29uc3Qgc3ogPSBNYXRoLnNpbihzLndpbmRBbmdsZSkgKiAwLjc2ICsgTWF0aC5zaW4oc3dpcmxBbmcpICogMC4yNDtcbiAgICAgICAgY29uc3QgbWFnID0gTWF0aC5oeXBvdChzeCwgc3opIHx8IDE7XG4gICAgICAgIHdpbmRYICs9IChzeCAvIG1hZykgKiBzLndpbmRTdHJlbmd0aCAqIGVmZjtcbiAgICAgICAgd2luZFogKz0gKHN6IC8gbWFnKSAqIHMud2luZFN0cmVuZ3RoICogZWZmO1xuICAgICAgICBmbGFzaCA9IE1hdGgubWF4KGZsYXNoLCBzLmxpZ2h0bmluZ0ZsYXNoICogZWRnZSk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgcmV0dXJuIHsgaW50ZW5zaXR5OiBjbGFtcChiZXN0SW50ZW5zaXR5LCAwLCAxKSwgd2luZFgsIHdpbmRaLCB3aW5kU3RyZW5ndGgsIG5hbWUsIGZsYXNoIH07XG4gIH1cblxuICBwcml2YXRlIGNvbXB1dGVXYXZlTW90aW9uKFxuICAgIHg6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgeWF3OiBudW1iZXIsXG4gICAgc3Rvcm1JbnRlbnNpdHk6IG51bWJlcixcbiAgICBwaGFzZU9mZnNldDogbnVtYmVyLFxuICApOiB7IGhlYXZlOiBudW1iZXI7IHBpdGNoOiBudW1iZXI7IHJvbGw6IG51bWJlciB9IHtcbiAgICBjb25zdCBzZWFSb3VnaG5lc3MgPSAxICsgc3Rvcm1JbnRlbnNpdHkgKiAyLjQgKyB0aGlzLnN3ZWxsSW50ZW5zaXR5ICogMS4xNTtcbiAgICBjb25zdCB0ID0gdGhpcy5lbGFwc2VkO1xuICAgIGNvbnN0IHcxID0gTWF0aC5zaW4oeCAqIDAuMDkgKyB0ICogMS42ICsgcGhhc2VPZmZzZXQpICogTWF0aC5jb3MoeiAqIDAuMDggKyB0ICogMS4yNSk7XG4gICAgY29uc3QgdzIgPSBNYXRoLnNpbigoeCAtIHopICogMC4xNCArIHQgKiAyLjM1ICsgcGhhc2VPZmZzZXQpICogMC41NTtcbiAgICBjb25zdCBzd2VsbFdhdmUgPSBNYXRoLnNpbihcbiAgICAgICh4ICogTWF0aC5jb3ModGhpcy5zd2VsbEFuZ2xlKSArIHogKiBNYXRoLnNpbih0aGlzLnN3ZWxsQW5nbGUpKSAqIDAuMDc1ICsgdCAqIDIuMCxcbiAgICApO1xuXG4gICAgY29uc3QgaGVhdmUgPSAodzEgKyB3MikgKiAwLjI0ICogc2VhUm91Z2huZXNzICsgc3dlbGxXYXZlICogMC4zMiAqIHRoaXMuc3dlbGxJbnRlbnNpdHk7XG4gICAgLy8gUGl0Y2ggYW5kIHJvbGwgZmVlbCBub3RpY2VhYmx5IGRyYW1hdGljIGluc2lkZSBzdG9ybXMgYW5kIGhlYXZ5IHN3ZWxsc1xuICAgIGNvbnN0IHN3ZWxsSGVhZGluZyA9IE1hdGguY29zKHlhdyAtIHRoaXMuc3dlbGxBbmdsZSk7XG4gICAgY29uc3QgcGl0Y2ggPVxuICAgICAgKE1hdGguY29zKHggKiAwLjA5ICsgdCAqIDIuMiArIHBoYXNlT2Zmc2V0KSAqIDAuMDQ1ICsgc3dlbGxXYXZlICogMC4wNyAqIHN3ZWxsSGVhZGluZykgKiBzZWFSb3VnaG5lc3M7XG4gICAgY29uc3Qgcm9sbCA9XG4gICAgICAoTWF0aC5zaW4oeiAqIDAuMTEgKyB0ICogMi43ICsgcGhhc2VPZmZzZXQpICogMC4wNzUgKyBNYXRoLmNvcyh0ICogMy40ICsgcGhhc2VPZmZzZXQpICogMC4wNSAqIHN0b3JtSW50ZW5zaXR5KSAqXG4gICAgICBzZWFSb3VnaG5lc3M7XG5cbiAgICByZXR1cm4ge1xuICAgICAgaGVhdmU6IGNsYW1wKGhlYXZlLCAtMS4yLCAxLjM1KSxcbiAgICAgIHBpdGNoOiBjbGFtcChwaXRjaCwgLTAuMjQsIDAuMjQpLFxuICAgICAgcm9sbDogY2xhbXAocm9sbCwgLTAuMzQsIDAuMzQpLFxuICAgIH07XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZU1lcmNoYW50KG1zOiBNZXJjaGFudFNoaXBTdGF0ZSwgZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIG1zLnRyYWRlQ29vbGRvd25zWzBdID0gTWF0aC5tYXgoMCwgbXMudHJhZGVDb29sZG93bnNbMF0gLSBkdCk7XG4gICAgbXMudHJhZGVDb29sZG93bnNbMV0gPSBNYXRoLm1heCgwLCBtcy50cmFkZUNvb2xkb3duc1sxXSAtIGR0KTtcblxuICAgIGNvbnN0IHN0b3JtU2FtcGxlID0gdGhpcy5zYW1wbGVTdG9ybUF0KG1zLngsIG1zLnopO1xuICAgIGNvbnN0IHdhdmUgPSB0aGlzLmNvbXB1dGVXYXZlTW90aW9uKG1zLngsIG1zLnosIG1zLnlhdywgc3Rvcm1TYW1wbGUuaW50ZW5zaXR5LCBtcy5pZCAqIDEuNCk7XG4gICAgbXMud2F2ZUhlYXZlID0gd2F2ZS5oZWF2ZTtcbiAgICBtcy53YXZlUGl0Y2ggPSB3YXZlLnBpdGNoO1xuICAgIG1zLndhdmVSb2xsID0gd2F2ZS5yb2xsO1xuXG4gICAgaWYgKG1zLmR3ZWxsVGltZXIgPiAwKSB7XG4gICAgICBtcy5kd2VsbFRpbWVyID0gTWF0aC5tYXgoMCwgbXMuZHdlbGxUaW1lciAtIGR0KTtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCB0YXJnZXRJc2xJZCA9IG1zLnJvdXRlW21zLndheXBvaW50SW5kZXggJSBtcy5yb3V0ZS5sZW5ndGhdO1xuICAgIGNvbnN0IHRhcmdldElzbCA9IHRoaXMuaXNsYW5kc1t0YXJnZXRJc2xJZF07XG4gICAgaWYgKCF0YXJnZXRJc2wpIHJldHVybjtcblxuICAgIGNvbnN0IHd4ID0gY2xhbXAoXG4gICAgICB0YXJnZXRJc2wueCArIE1hdGguY29zKHRhcmdldElzbC5kb2NrQW5nbGUpICogKHRhcmdldElzbC5yYWRpdXMgKyAxNy41KSxcbiAgICAgIC1XT1JMRF9IQUxGX1NJWkUgKyAxOCxcbiAgICAgIFdPUkxEX0hBTEZfU0laRSAtIDE4LFxuICAgICk7XG4gICAgY29uc3Qgd3ogPSBjbGFtcChcbiAgICAgIHRhcmdldElzbC56ICsgTWF0aC5zaW4odGFyZ2V0SXNsLmRvY2tBbmdsZSkgKiAodGFyZ2V0SXNsLnJhZGl1cyArIDE3LjUpLFxuICAgICAgLVdPUkxEX0hBTEZfU0laRSArIDE4LFxuICAgICAgV09STERfSEFMRl9TSVpFIC0gMTgsXG4gICAgKTtcblxuICAgIGNvbnN0IGR4ID0gd3ggLSBtcy54O1xuICAgIGNvbnN0IGR6ID0gd3ogLSBtcy56O1xuICAgIGNvbnN0IGRpc3QgPSBNYXRoLmh5cG90KGR4LCBkeik7XG5cbiAgICBpZiAoZGlzdCA8IDYuNSkge1xuICAgICAgbXMud2F5cG9pbnRJbmRleCA9IChtcy53YXlwb2ludEluZGV4ICsgMSkgJSBtcy5yb3V0ZS5sZW5ndGg7XG4gICAgICBtcy5kd2VsbFRpbWVyID0gMy4yO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGNvbnN0IGRlc2lyZWRZYXcgPSBNYXRoLmF0YW4yKC1keCwgLWR6KTtcbiAgICBjb25zdCBkaWZmID0gbm9ybWFsaXplQW5nbGUoZGVzaXJlZFlhdyAtIG1zLnlhdyk7XG4gICAgbXMueWF3ID0gbm9ybWFsaXplQW5nbGUobXMueWF3ICsgY2xhbXAoZGlmZiwgLTIuMCAqIGR0LCAyLjAgKiBkdCkpO1xuXG4gICAgY29uc3QgZnggPSAtTWF0aC5zaW4obXMueWF3KTtcbiAgICBjb25zdCBmeiA9IC1NYXRoLmNvcyhtcy55YXcpO1xuICAgIGNvbnN0IHN0b3JtRHJhZyA9IDEgLSBzdG9ybVNhbXBsZS5pbnRlbnNpdHkgKiAwLjIyO1xuICAgIG1zLnggPSBjbGFtcChcbiAgICAgIG1zLnggKyAoZnggKiBtcy5zcGVlZCAqIHN0b3JtRHJhZyArIHN0b3JtU2FtcGxlLndpbmRYICogMC4yMikgKiBkdCxcbiAgICAgIC1XT1JMRF9IQUxGX1NJWkUgKyAxNCxcbiAgICAgIFdPUkxEX0hBTEZfU0laRSAtIDE0LFxuICAgICk7XG4gICAgbXMueiA9IGNsYW1wKFxuICAgICAgbXMueiArIChmeiAqIG1zLnNwZWVkICogc3Rvcm1EcmFnICsgc3Rvcm1TYW1wbGUud2luZFogKiAwLjIyKSAqIGR0LFxuICAgICAgLVdPUkxEX0hBTEZfU0laRSArIDE0LFxuICAgICAgV09STERfSEFMRl9TSVpFIC0gMTQsXG4gICAgKTtcblxuICAgIC8vIFNtb290aCBpc2xhbmQgYXZvaWRhbmNlIHNvIG1lcmNoYW50IHNoaXBzIHNraXJ0IGNsZWFubHkgYXJvdW5kIHNob3Jlc1xuICAgIGZvciAoY29uc3QgaXNsIG9mIHRoaXMuaXNsYW5kcykge1xuICAgICAgY29uc3QgaXggPSBtcy54IC0gaXNsLng7XG4gICAgICBjb25zdCBpeiA9IG1zLnogLSBpc2wuejtcbiAgICAgIGNvbnN0IGQgPSBNYXRoLmh5cG90KGl4LCBpeik7XG4gICAgICBjb25zdCBtaW5EID0gaXNsLnJhZGl1cyArIDQuNTtcbiAgICAgIGlmIChkIDwgbWluRCAmJiBkID4gMC4wMDEpIHtcbiAgICAgICAgbXMueCA9IGlzbC54ICsgKGl4IC8gZCkgKiBtaW5EO1xuICAgICAgICBtcy56ID0gaXNsLnogKyAoaXogLyBkKSAqIG1pbkQ7XG4gICAgICB9XG4gICAgfVxuICAgIGZvciAoY29uc3QgdGkgb2YgdGhpcy50cmVhc3VyZUlzbGFuZHMpIHtcbiAgICAgIGNvbnN0IGl4ID0gbXMueCAtIHRpLng7XG4gICAgICBjb25zdCBpeiA9IG1zLnogLSB0aS56O1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QoaXgsIGl6KTtcbiAgICAgIGNvbnN0IG1pbkQgPSB0aS5yYWRpdXMgKyA0LjI7XG4gICAgICBpZiAoZCA8IG1pbkQgJiYgZCA+IDAuMDAxKSB7XG4gICAgICAgIG1zLnggPSB0aS54ICsgKGl4IC8gZCkgKiBtaW5EO1xuICAgICAgICBtcy56ID0gdGkueiArIChpeiAvIGQpICogbWluRDtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZVBsYXllcihwOiBQbGF5ZXJTdGF0ZSwgaW5wOiBQbGF5ZXJJbnB1dCwgZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIHAuY2Fubm9uQ29vbGRvd24gPSBNYXRoLm1heCgwLCBwLmNhbm5vbkNvb2xkb3duIC0gZHQpO1xuICAgIHAuYm9hcmRpbmdDb29sZG93biA9IE1hdGgubWF4KDAsIHAuYm9hcmRpbmdDb29sZG93biAtIGR0KTtcbiAgICBwLnRyYWRlQ29vbGRvd24gPSBNYXRoLm1heCgwLCBwLnRyYWRlQ29vbGRvd24gLSBkdCk7XG4gICAgcC5zdG9ybUFsZXJ0Q29vbGRvd24gPSBNYXRoLm1heCgwLCBwLnN0b3JtQWxlcnRDb29sZG93biAtIGR0KTtcbiAgICBwLnNoYWtlID0gTWF0aC5tYXgoMCwgcC5zaGFrZSAtIGR0ICogMS45KTtcblxuICAgIGlmIChwLmFsZXJ0KSB7XG4gICAgICBwLmFsZXJ0LnRpbWVyIC09IGR0O1xuICAgICAgaWYgKHAuYWxlcnQudGltZXIgPD0gMCkgcC5hbGVydCA9IG51bGw7XG4gICAgfVxuXG4gICAgLy8gU2lua2luZyBhbmltYXRpb24gc2VxdWVuY2UgYmVmb3JlIHJlc3Bhd25pbmcgYXQgb3duZWQgaXNsYW5kIC8gaG9tZSB3YXRlcnNcbiAgICBpZiAocC5zaW5raW5nKSB7XG4gICAgICBwLnNpbmtpbmcuZWxhcHNlZCArPSBkdDtcbiAgICAgIHAuc2lua2luZy5zcGxhc2hUaW1lciAtPSBkdDtcbiAgICAgIGlmIChwLnNpbmtpbmcuc3BsYXNoVGltZXIgPD0gMCAmJiBwLnNpbmtpbmcuZWxhcHNlZCA8IHAuc2lua2luZy5kdXJhdGlvbiAqIDAuOSkge1xuICAgICAgICBwLnNpbmtpbmcuc3BsYXNoVGltZXIgPSAwLjI2O1xuICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3NwbGFzaCcsIHg6IHAueCwgejogcC56LCBwbGF5ZXJJZDogcC5pZCB9KTtcbiAgICAgIH1cbiAgICAgIGlmIChwLnNpbmtpbmcuZWxhcHNlZCA+PSBwLnNpbmtpbmcuZHVyYXRpb24pIHtcbiAgICAgICAgY29uc3QgcyA9IHAuc2lua2luZztcbiAgICAgICAgcC5zaW5raW5nID0gbnVsbDtcbiAgICAgICAgcC54ID0gcy5yZXNwYXduWDtcbiAgICAgICAgcC56ID0gcy5yZXNwYXduWjtcbiAgICAgICAgcC5ocCA9IHMucGVuZGluZ0hwO1xuICAgICAgICBwLmNyZXcgPSBzLnBlbmRpbmdDcmV3O1xuICAgICAgICBpZiAocy5yZXNldFN0YXRzKSB7XG4gICAgICAgICAgcC5lbmVyZ3kgPSA3NTtcbiAgICAgICAgICBwLnNhdGlzZmFjdGlvbiA9IDcwO1xuICAgICAgICB9XG4gICAgICAgIHAuc3BlZWQgPSAwO1xuICAgICAgICBwLnR1cm5WZWwgPSAwO1xuICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ3NwbGFzaCcsIHg6IHAueCwgejogcC56LCBwbGF5ZXJJZDogcC5pZCB9KTtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICB0aGlzLnZhbGlkYXRlTG9ja09uKHApO1xuXG4gICAgLy8gQnJhd2wgdGltZXIgcmVjb3ZlcnlcbiAgICBpZiAocC5icmF3bFRpbWVyID4gMCkge1xuICAgICAgcC5icmF3bFRpbWVyIC09IGR0O1xuICAgICAgaWYgKHAuYnJhd2xUaW1lciA8PSAwKSB7XG4gICAgICAgIHAuYnJhd2xUaW1lciA9IDA7XG4gICAgICAgIHAuYnJhd2xJbmNhcGFjaXRhdGVkID0gMDtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBFbmVyZ3kgJiBTYXRpc2ZhY3Rpb24gZ3JhZHVhbCBkZWNheSAoc2xpZ2h0bHkgZmFzdGVyIHNvIGZvb2QgJiBydW0gbWFuYWdlbWVudCBpcyBtZWFuaW5nZnVsKVxuICAgIGNvbnN0IGRpZmZDZmcgPSBESUZGSUNVTFRZX1NFVFRJTkdTW3RoaXMuZGlmZmljdWx0eV07XG4gICAgY29uc3QgaXNNb3ZpbmcgPSBNYXRoLmFicyhpbnAuZm9yd2FyZCkgPiAwLjA1O1xuICAgIGNvbnN0IGNyZXdTY2FsZSA9IDEgKyBNYXRoLm1heCgwLCBwLmNyZXcgLSAxMCkgKiAwLjAyMjtcbiAgICBjb25zdCBzYXREZWNheU11bHQgPSAodGhpcy5oYXNBcnRpZmFjdChwLCAnYm90dG9tbGVzc19ydW0nKSA/IDAuNSA6IDEuMCkgKiBkaWZmQ2ZnLnNhdERyYWluTXVsdDtcbiAgICBwLmVuZXJneSA9IGNsYW1wKHAuZW5lcmd5IC0gZHQgKiAoaXNNb3ZpbmcgPyAxLjQyIDogMC42OCkgKiBjcmV3U2NhbGUgKiBkaWZmQ2ZnLmVuZXJneURyYWluTXVsdCwgMCwgMTAwKTtcbiAgICBwLnNhdGlzZmFjdGlvbiA9IGNsYW1wKHAuc2F0aXNmYWN0aW9uIC0gZHQgKiAwLjk4ICogY3Jld1NjYWxlICogc2F0RGVjYXlNdWx0LCAwLCAxMDApO1xuXG4gICAgLy8gU3RhcnZhdGlvbiBjaGVja1xuICAgIGlmIChwLmVuZXJneSA8PSAwLjEpIHtcbiAgICAgIHAuc2F0aXNmYWN0aW9uID0gY2xhbXAocC5zYXRpc2ZhY3Rpb24gLSBkdCAqIDEuOCAqIHNhdERlY2F5TXVsdCwgMCwgMTAwKTtcbiAgICAgIGlmIChNYXRoLmZsb29yKHRoaXMuZWxhcHNlZCAqIDIpICE9PSBNYXRoLmZsb29yKCh0aGlzLmVsYXBzZWQgLSBkdCkgKiAyKSAmJiBwLmNyZXcgPiAyKSB7XG4gICAgICAgIC8vIEdlbnRsZSBzdGFydmF0aW9uIHBlbmFsdHkgZXZlcnkgfjYgc2Vjb25kc1xuICAgICAgICBpZiAoTWF0aC5mbG9vcih0aGlzLmVsYXBzZWQpICUgNiA9PT0gMCkge1xuICAgICAgICAgIHAuY3JldyA9IE1hdGgubWF4KDEsIHAuY3JldyAtIDEpO1xuICAgICAgICAgIGNvbnN0IGZlZWRLZXkgPSBwLmlkID09PSAwID8gJ0YnIDogJ00nO1xuICAgICAgICAgIHRoaXMuc2V0QWxlcnQocCwgYFlvdXIgY3JldyBpcyBzdGFydmluZyEgRmVlZCB0aGVtIChbJHtmZWVkS2V5fV0pIWAsICdkYW5nZXInLCAyLjUpO1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gSW50ZXJuYWwgQnJhd2wgdHJpZ2dlciB3aGVuIG1vb2QgZHJvcHMgdG9vIGxvdyAodGhyZXNob2xkIHNjYWxlcyB3aXRoIGRpZmZpY3VsdHkpXG4gICAgaWYgKHAuc2F0aXNmYWN0aW9uIDwgZGlmZkNmZy5icmF3bFRocmVzaG9sZCAmJiBwLmJyYXdsVGltZXIgPD0gMCAmJiBwLmNyZXcgPj0gNCkge1xuICAgICAgcC5icmF3bEluY2FwYWNpdGF0ZWQgPSBNYXRoLm1pbigzLCBNYXRoLm1heCgyLCBNYXRoLmZsb29yKHAuY3JldyAqIDAuMykpKTtcbiAgICAgIHAuYnJhd2xUaW1lciA9IDcuNTtcbiAgICAgIHAuc2hha2UgPSBNYXRoLm1heChwLnNoYWtlLCAwLjUpO1xuICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgcCxcbiAgICAgICAgYENyZXcgYnJhd2wgYnJva2Ugb3V0ISAtJHtwLmJyYXdsSW5jYXBhY2l0YXRlZH0gYWN0aXZlIHNhaWxvcnMuIFNlcnZlIHJ1bSFgLFxuICAgICAgICAnZGFuZ2VyJyxcbiAgICAgICAgNC4wLFxuICAgICAgKTtcbiAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnYnJhd2wnLCB4OiBwLngsIHo6IHAueiwgcGxheWVySWQ6IHAuaWQgfSk7XG4gICAgfVxuXG4gICAgLy8gVXJnZW50IEh1bGwgUmVwYWlyIG9uIHdhdGVyIChTaXJlbidzIEh1bGwgUGxhdGluZyBncmFudHMgKzUwJSBmYXN0ZXIgaHVsbCByZXBhaXJzKVxuICAgIGlmIChwLnJlcGFpcmluZykge1xuICAgICAgaWYgKHAuaHAgPj0gcC5tYXhIcCkge1xuICAgICAgICBwLmhwID0gcC5tYXhIcDtcbiAgICAgICAgcC5yZXBhaXJpbmcgPSBmYWxzZTtcbiAgICAgICAgdGhpcy5zZXRBbGVydChwLCAnSHVsbCByZXBhaXJzIGNvbXBsZXRlIScsICdpbmZvJywgMi4wKTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IHJlcGFpck11bHQgPSB0aGlzLmhhc0FydGlmYWN0KHAsICdzaXJlbl9odWxsJykgPyAxLjUgOiAxLjA7XG4gICAgICAgIHAuaHAgPSBNYXRoLm1pbihwLm1heEhwLCBwLmhwICsgUkVQQUlSX0hQX1BFUl9TRUMgKiByZXBhaXJNdWx0ICogZHQpO1xuICAgICAgICBwLnJlcGFpclRpY2tUaW1lciAtPSBkdDtcbiAgICAgICAgaWYgKHAucmVwYWlyVGlja1RpbWVyIDw9IDApIHtcbiAgICAgICAgICBwLnJlcGFpclRpY2tUaW1lciA9IDAuODU7XG4gICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdyZXBhaXInLCB4OiBwLngsIHo6IHAueiwgcGxheWVySWQ6IHAuaWQgfSk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBTYW1wbGUgZHluYW1pYyBzdG9ybSB6b25lICYgb2NlYW4gd2F2ZSBtb3Rpb24gYXQgcGxheWVyJ3MgcG9zaXRpb25cbiAgICBjb25zdCBzdG9ybSA9IHRoaXMuc2FtcGxlU3Rvcm1BdChwLngsIHAueik7XG4gICAgY29uc3QgcHJldkluU3Rvcm0gPSBwLmluU3Rvcm1JbnRlbnNpdHkgPiAwLjE4O1xuICAgIHAuaW5TdG9ybUludGVuc2l0eSA9IHN0b3JtLmludGVuc2l0eTtcbiAgICBwLnN0b3JtTmFtZSA9IHN0b3JtLm5hbWU7XG5cbiAgICAvLyBTdG9ybXMgbWlsZGx5IGRhbWFnZSBzaGlwIGh1bGwgaGVhbHRoIGFuZCBjcmV3IG1vb2Qgb3ZlciB0aW1lXG4gICAgaWYgKHN0b3JtLmludGVuc2l0eSA+IDAuMTIpIHtcbiAgICAgIHAuaHAgPSBNYXRoLm1heCg1LCBwLmhwIC0gZHQgKiBTVE9STV9IVUxMX0RQUyAqIHN0b3JtLmludGVuc2l0eSAqIGRpZmZDZmcuc3Rvcm1TdHJlbmd0aE11bHQpO1xuICAgICAgcC5zYXRpc2ZhY3Rpb24gPSBjbGFtcChwLnNhdGlzZmFjdGlvbiAtIGR0ICogU1RPUk1fTU9PRF9EUFMgKiBzdG9ybS5pbnRlbnNpdHkgKiBzYXREZWNheU11bHQsIDAsIDEwMCk7XG4gICAgfVxuXG4gICAgY29uc3QgZngwID0gLU1hdGguc2luKHAueWF3KTtcbiAgICBjb25zdCBmejAgPSAtTWF0aC5jb3MocC55YXcpO1xuICAgIGNvbnN0IHdpbmRNYWcgPSBNYXRoLmh5cG90KHN0b3JtLndpbmRYLCBzdG9ybS53aW5kWik7XG4gICAgcC5zdG9ybVdpbmRBbGlnbiA9IHdpbmRNYWcgPiAwLjAxID8gKGZ4MCAqIHN0b3JtLndpbmRYICsgZnowICogc3Rvcm0ud2luZFopIC8gd2luZE1hZyA6IDA7XG5cbiAgICBpZiAoIXByZXZJblN0b3JtICYmIHN0b3JtLmludGVuc2l0eSA+IDAuMiAmJiBwLnN0b3JtQWxlcnRDb29sZG93biA8PSAwKSB7XG4gICAgICBwLnN0b3JtQWxlcnRDb29sZG93biA9IDkuMDtcbiAgICAgIHRoaXMuc2V0QWxlcnQoXG4gICAgICAgIHAsXG4gICAgICAgIGBFbnRlcmVkICR7c3Rvcm0ubmFtZX0hIFN0b3JtIGRyYWlucyBodWxsICYgbW9vZCBcdTIwMTQgcmlkZSB0aGUgdGFpbHdpbmQgb3V0IWAsXG4gICAgICAgICdkYW5nZXInLFxuICAgICAgICAzLjQsXG4gICAgICApO1xuICAgIH1cblxuICAgIGNvbnN0IHdhdmUgPSB0aGlzLmNvbXB1dGVXYXZlTW90aW9uKHAueCwgcC56LCBwLnlhdywgc3Rvcm0uaW50ZW5zaXR5LCBwLmlkICogMS45KTtcbiAgICBwLndhdmVIZWF2ZSA9IHdhdmUuaGVhdmU7XG4gICAgcC53YXZlUGl0Y2ggPSB3YXZlLnBpdGNoO1xuICAgIHAud2F2ZVJvbGwgPSB3YXZlLnJvbGw7XG5cbiAgICAvLyBMb2NrIG1vdmVtZW50IHdoaWxlIGFjdGl2ZWx5IHJhaWRpbmcgYW4gaXNsYW5kIGRvY2tcbiAgICBpZiAocC5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwpIHtcbiAgICAgIHAuc3BlZWQgPSAwO1xuICAgICAgcC50dXJuVmVsID0gMDtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBTdGVlcmluZyAmIFNhaWxpbmcgKENvbXBhc3Mgb2YgdGhlIFN3aWZ0IFdpbmQ6ICsyMCUgYmFzZSBzcGVlZCAmIHJlZHVjZWQgYm9vc3QgaHVsbCBkYW1hZ2UpXG4gICAgY29uc3QgaGFzU3dpZnRXaW5kID0gdGhpcy5oYXNBcnRpZmFjdChwLCAnc3dpZnRfd2luZCcpO1xuICAgIGNvbnN0IGVuZXJneUZhY3RvciA9IDAuNjUgKyAwLjM1ICogKHAuZW5lcmd5IC8gMTAwKTtcbiAgICBjb25zdCBsZXZlbE11bHQgPSAxICsgKHAuc3BlZWRMZXZlbCAtIDEpICogMC4xMjtcbiAgICBjb25zdCBhcnRpZmFjdFNwZWVkTXVsdCA9IGhhc1N3aWZ0V2luZCA/IDEuMiA6IDEuMDtcbiAgICBjb25zdCByZXBhaXJTbG93ID0gcC5yZXBhaXJpbmcgPyAwLjcyIDogMS4wO1xuXG4gICAgLy8gUmlzay9SZXdhcmQgaW4gc3Rvcm1zOiB0YWlsd2luZCBzcGVlZHMgeW91IHVwLCBoZWFkd2luZCBzbG93cyB5b3UgZG93blxuICAgIGxldCBzdG9ybVNwZWVkTXVsdCA9IDEuMDtcbiAgICBpZiAoc3Rvcm0uaW50ZW5zaXR5ID4gMC4wOCkge1xuICAgICAgaWYgKHAuc3Rvcm1XaW5kQWxpZ24gPj0gMCkge1xuICAgICAgICBzdG9ybVNwZWVkTXVsdCA9IDEgKyBwLnN0b3JtV2luZEFsaWduICogU1RPUk1fVEFJTFdJTkRfQk9OVVMgKiBzdG9ybS5pbnRlbnNpdHk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICBzdG9ybVNwZWVkTXVsdCA9IDEgKyBwLnN0b3JtV2luZEFsaWduICogU1RPUk1fSEVBRFdJTkRfUEVOQUxUWSAqIHN0b3JtLmludGVuc2l0eTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBsZXQgYm9vc3RNdWx0ID0gMS4wO1xuICAgIGlmIChpbnAuYm9vc3QgJiYgaW5wLmZvcndhcmQgPiAwLjEpIHtcbiAgICAgIGJvb3N0TXVsdCA9IDEuMzI7XG4gICAgICBjb25zdCBzdG9ybUhlYXRNdWx0ID0gMSArIHN0b3JtLmludGVuc2l0eSAqIDAuODU7XG4gICAgICBwLmJvb3N0SGVhdCA9IE1hdGgubWluKDQuMCwgcC5ib29zdEhlYXQgKyBkdCAqIChoYXNTd2lmdFdpbmQgPyAwLjc1IDogMS4wKSAqIHN0b3JtSGVhdE11bHQpO1xuICAgICAgcC5lbmVyZ3kgPSBjbGFtcChwLmVuZXJneSAtIGR0ICogKDIuMCArIHN0b3JtLmludGVuc2l0eSAqIDAuNyksIDAsIDEwMCk7XG5cbiAgICAgIC8vIFJpc2s6IGJvb3N0aW5nIGluc2lkZSBhIHN0b3JtIGNhdXNlcyBpbW1lZGlhdGUgaHVsbCBzdHJhaW4hXG4gICAgICBpZiAoc3Rvcm0uaW50ZW5zaXR5ID4gMC4yKSB7XG4gICAgICAgIGNvbnN0IHN0cmFpblJhdGUgPSBTVE9STV9CT09TVF9IVUxMX1NUUkFJTiAqIHN0b3JtLmludGVuc2l0eSAqIChoYXNTd2lmdFdpbmQgPyAwLjU1IDogMS4wKTtcbiAgICAgICAgcC5ocCA9IE1hdGgubWF4KDgsIHAuaHAgLSBkdCAqIHN0cmFpblJhdGUpO1xuICAgICAgICBwLnNoYWtlID0gTWF0aC5tYXgocC5zaGFrZSwgMC4yMiAqIHN0b3JtLmludGVuc2l0eSk7XG4gICAgICAgIGlmIChNYXRoLmZsb29yKHRoaXMuZWxhcHNlZCAqIDIpICE9PSBNYXRoLmZsb29yKCh0aGlzLmVsYXBzZWQgLSBkdCkgKiAyKSAmJiBwLnN0b3JtQWxlcnRDb29sZG93biA8PSA1LjUpIHtcbiAgICAgICAgICB0aGlzLnNldEFsZXJ0KHAsICdTdG9ybSB3YXZlcyBzdHJhaW5pbmcgaHVsbCB1bmRlciBib29zdCEgRWFzZSBvZmYgc3BlZWQhJywgJ2RhbmdlcicsIDIuMik7XG4gICAgICAgIH1cbiAgICAgIH1cblxuICAgICAgLy8gT3ZlcnVzaW5nIHNwZWVkIGJvb3N0IHNsb3dseSBkYW1hZ2VzIHNoaXAgaGVhbHRoXG4gICAgICBpZiAocC5ib29zdEhlYXQgPiAxLjI1KSB7XG4gICAgICAgIGNvbnN0IGJvb3N0RG1nUmF0ZSA9IGhhc1N3aWZ0V2luZCA/IDMuMjUgOiA2LjU7XG4gICAgICAgIHAuaHAgPSBNYXRoLm1heCg4LCBwLmhwIC0gZHQgKiBib29zdERtZ1JhdGUpO1xuICAgICAgICBpZiAoTWF0aC5mbG9vcih0aGlzLmVsYXBzZWQgKiAyKSAhPT0gTWF0aC5mbG9vcigodGhpcy5lbGFwc2VkIC0gZHQpICogMikgJiYgcC5ocCA8IDUwKSB7XG4gICAgICAgICAgY29uc3QgcmVwYWlyS2V5ID0gcC5pZCA9PT0gMCA/ICdDJyA6ICc7JztcbiAgICAgICAgICB0aGlzLnNldEFsZXJ0KHAsIGBPdmVydXNpbmcgc3BlZWQgYm9vc3QgaXMgZGFtYWdpbmcgdGhlIGh1bGwhIChbJHtyZXBhaXJLZXl9XSBSZXBhaXIpYCwgJ2RhbmdlcicsIDIuMCk7XG4gICAgICAgIH1cbiAgICAgIH1cbiAgICB9IGVsc2Uge1xuICAgICAgcC5ib29zdEhlYXQgPSBNYXRoLm1heCgwLCBwLmJvb3N0SGVhdCAtIGR0ICogMS4xKTtcbiAgICB9XG5cbiAgICBjb25zdCBtYXhTcGVlZCA9XG4gICAgICBTSElQX0JBU0VfU1BFRUQgKiBhcnRpZmFjdFNwZWVkTXVsdCAqIGxldmVsTXVsdCAqIGVuZXJneUZhY3RvciAqIHJlcGFpclNsb3cgKiBib29zdE11bHQgKiBzdG9ybVNwZWVkTXVsdDtcbiAgICBjb25zdCB0YXJnZXRTcGVlZCA9IGlucC5mb3J3YXJkID49IDAgPyBpbnAuZm9yd2FyZCAqIG1heFNwZWVkIDogaW5wLmZvcndhcmQgKiBtYXhTcGVlZCAqIDAuNDU7XG4gICAgY29uc3QgYWNjZWxMZXJwID0gTWF0aC5tYXgoMS44LCA0LjUgLSBzdG9ybS5pbnRlbnNpdHkgKiAyLjEgLSB0aGlzLnN3ZWxsSW50ZW5zaXR5ICogMC42KTtcbiAgICBwLnNwZWVkICs9ICh0YXJnZXRTcGVlZCAtIHAuc3BlZWQpICogTWF0aC5taW4oMSwgZHQgKiBhY2NlbExlcnApO1xuXG4gICAgLy8gSGVhdmllciB0dXJuaW5nIGluZXJ0aWEgaW5zaWRlIHN0b3JtcyAmIGhlYXZ5IG9jZWFuIHN3ZWxsc1xuICAgIGNvbnN0IHR1cm5SYXRlID1cbiAgICAgIFNISVBfVFVSTl9TUEVFRCAqXG4gICAgICAoMC42NSArIDAuMzUgKiBNYXRoLm1pbigxLCBNYXRoLmFicyhwLnNwZWVkKSAvIDgpKSAqXG4gICAgICAoMSAtIHN0b3JtLmludGVuc2l0eSAqIDAuMjIpO1xuICAgIGNvbnN0IHRhcmdldFR1cm5WZWwgPSAtaW5wLnR1cm4gKiB0dXJuUmF0ZTtcbiAgICBjb25zdCB0dXJuUmVzcG9uc2l2ZW5lc3MgPSBNYXRoLm1heCgyLjQsIDExLjAgLSBzdG9ybS5pbnRlbnNpdHkgKiA3LjYgLSB0aGlzLnN3ZWxsSW50ZW5zaXR5ICogMi4yKTtcbiAgICBwLnR1cm5WZWwgKz0gKHRhcmdldFR1cm5WZWwgLSBwLnR1cm5WZWwpICogTWF0aC5taW4oMSwgZHQgKiB0dXJuUmVzcG9uc2l2ZW5lc3MpO1xuICAgIC8vIFN1YnRsZSB3YXZlIHRvcnF1ZSBudWRnaW5nIGhlYWRpbmcgaW5zaWRlIGhlYXZ5IHN0b3Jtc1xuICAgIGNvbnN0IHdhdmVUb3JxdWUgPVxuICAgICAgc3Rvcm0uaW50ZW5zaXR5ID4gMC4xNVxuICAgICAgICA/IE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDIuNiArIHAuaWQgKiAyLjEpICogMC4zMiAqIHN0b3JtLmludGVuc2l0eVxuICAgICAgICA6IDA7XG4gICAgcC55YXcgKz0gKHAudHVyblZlbCArIHdhdmVUb3JxdWUpICogZHQ7XG5cbiAgICAvLyBGb3J3YXJkIHZlY3RvciBtYXRjaGVzIGdsVEYgc2hpcCBib3cgKC1aKSByb3RhdGVkIGJ5IHlhdyBhcm91bmQgWVxuICAgIGNvbnN0IGZ4ID0gLU1hdGguc2luKHAueWF3KTtcbiAgICBjb25zdCBmeiA9IC1NYXRoLmNvcyhwLnlhdyk7XG5cbiAgICAvLyBDcm9zc3dpbmQgJiBvY2VhbiBzd2VsbCBkcmlmdCBmb3JjZXNcbiAgICBjb25zdCBzd2VsbERyaWZ0WCA9IE1hdGguY29zKHRoaXMuc3dlbGxBbmdsZSkgKiB0aGlzLnN3ZWxsSW50ZW5zaXR5ICogMi4yO1xuICAgIGNvbnN0IHN3ZWxsRHJpZnRaID0gTWF0aC5zaW4odGhpcy5zd2VsbEFuZ2xlKSAqIHRoaXMuc3dlbGxJbnRlbnNpdHkgKiAyLjI7XG4gICAgY29uc3QgZHJpZnRYID0gc3Rvcm0ud2luZFggKiAwLjU1ICsgc3dlbGxEcmlmdFg7XG4gICAgY29uc3QgZHJpZnRaID0gc3Rvcm0ud2luZFogKiAwLjU1ICsgc3dlbGxEcmlmdFo7XG5cbiAgICBwLnggKz0gKGZ4ICogcC5zcGVlZCArIGRyaWZ0WCkgKiBkdDtcbiAgICBwLnogKz0gKGZ6ICogcC5zcGVlZCArIGRyaWZ0WikgKiBkdDtcblxuICAgIC8vIFdvcmxkIGJvdW5kYXJ5IGNsYW1wXG4gICAgcC54ID0gY2xhbXAocC54LCAtV09STERfSEFMRl9TSVpFLCBXT1JMRF9IQUxGX1NJWkUpO1xuICAgIHAueiA9IGNsYW1wKHAueiwgLVdPUkxEX0hBTEZfU0laRSwgV09STERfSEFMRl9TSVpFKTtcblxuICAgIC8vIElzbGFuZCBzb2xpZCBjb2xsaXNpb24gcHVzaC1vdXQgKHNtb290aCBzbGlkaW5nIGFyb3VuZCBzaG9yZSlcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiB0aGlzLmlzbGFuZHMpIHtcbiAgICAgIGNvbnN0IGR4ID0gcC54IC0gaXNsLng7XG4gICAgICBjb25zdCBkeiA9IHAueiAtIGlzbC56O1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QoZHgsIGR6KTtcbiAgICAgIGNvbnN0IG1pbkQgPSBpc2wucmFkaXVzICsgMi44O1xuICAgICAgaWYgKGQgPCBtaW5EICYmIGQgPiAwLjAwMSkge1xuICAgICAgICBwLnggPSBpc2wueCArIChkeCAvIGQpICogbWluRDtcbiAgICAgICAgcC56ID0gaXNsLnogKyAoZHogLyBkKSAqIG1pbkQ7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gSGlkZGVuIFRyZWFzdXJlIElzbGFuZCBzb2xpZCBjb2xsaXNpb24gcHVzaC1vdXRcbiAgICBmb3IgKGNvbnN0IHRpIG9mIHRoaXMudHJlYXN1cmVJc2xhbmRzKSB7XG4gICAgICBjb25zdCBkeCA9IHAueCAtIHRpLng7XG4gICAgICBjb25zdCBkeiA9IHAueiAtIHRpLno7XG4gICAgICBjb25zdCBkID0gTWF0aC5oeXBvdChkeCwgZHopO1xuICAgICAgY29uc3QgbWluRCA9IHRpLnJhZGl1cyArIDIuNjtcbiAgICAgIGlmIChkIDwgbWluRCAmJiBkID4gMC4wMDEpIHtcbiAgICAgICAgcC54ID0gdGkueCArIChkeCAvIGQpICogbWluRDtcbiAgICAgICAgcC56ID0gdGkueiArIChkeiAvIGQpICogbWluRDtcbiAgICAgIH1cbiAgICB9XG4gIH1cblxuICBwcml2YXRlIHVwZGF0ZUlzbGFuZChpc2w6IElzbGFuZFN0YXRlLCBkdDogbnVtYmVyKTogdm9pZCB7XG4gICAgLy8gUHJvZHVjdGlvbiBvbiBjb2xvbml6ZWQgaXNsYW5kcyBzY2FsZXMgd2l0aCBnYXJyaXNvbiBzaXplIGFuZCBpc2xhbmQgcmVzb3VyY2Ugc3BlY2lhbHR5XG4gICAgaWYgKGlzbC5vd25lciAhPT0gLTEgJiYgaXNsLmdhcnJpc29uID4gMCAmJiBpc2wudW5kZXJSYWlkQnkgPT09IG51bGwpIHtcbiAgICAgIGNvbnN0IG11bHQgPSAxICsgaXNsLmdhcnJpc29uICogMC4yODtcbiAgICAgIGlzbC5zdG9yZWRGb29kID0gTWF0aC5taW4oNDUsIGlzbC5zdG9yZWRGb29kICsgZHQgKiAwLjc4ICogbXVsdCAqIGlzbC5mb29kUmF0ZSk7XG4gICAgICBpc2wuc3RvcmVkRHJpbmtzID0gTWF0aC5taW4oMzYsIGlzbC5zdG9yZWREcmlua3MgKyBkdCAqIDAuNjIgKiBtdWx0ICogaXNsLmRyaW5rUmF0ZSk7XG4gICAgICBpc2wuc3RvcmVkU3VwcGxpZXMgPSBNYXRoLm1pbig2NSwgaXNsLnN0b3JlZFN1cHBsaWVzICsgZHQgKiAwLjU4ICogbXVsdCAqIGlzbC5zdXBwbHlSYXRlKTtcbiAgICB9XG5cbiAgICAvLyBBY3RpdmUgUmFpZCByZXNvbHV0aW9uIChzdXBwb3J0cyBib3RoIFBsYXllciBhbmQgQUkgYXR0YWNrZXJzKVxuICAgIGlmIChpc2wudW5kZXJSYWlkQnkgIT09IG51bGwpIHtcbiAgICAgIGNvbnN0IGlzUGxheWVyQXRrID0gaXNsLnVuZGVyUmFpZEJ5ID09PSAwIHx8IGlzbC51bmRlclJhaWRCeSA9PT0gMTtcbiAgICAgIGNvbnN0IHBBdHRhY2tlciA9IGlzUGxheWVyQXRrID8gdGhpcy5wbGF5ZXJzW2lzbC51bmRlclJhaWRCeV0gOiBudWxsO1xuICAgICAgY29uc3QgYWlBdHRhY2tlciA9ICFpc1BsYXllckF0ayA/IHRoaXMuYWlDYXB0YWluc1tpc2wudW5kZXJSYWlkQnkgLSAyXSA6IG51bGw7XG5cbiAgICAgIGlmIChwQXR0YWNrZXIgJiYgcEF0dGFja2VyLmFjdGl2ZVJhaWRJc2xhbmRJZCAhPT0gaXNsLmlkKSB7XG4gICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICAgIGlmIChhaUF0dGFja2VyICYmIChhaUF0dGFja2VyLmFjdGl2ZVJhaWRJc2xhbmRJZCAhPT0gaXNsLmlkIHx8IGFpQXR0YWNrZXIucmVzcGF3blRpbWVyID4gMCkpIHtcbiAgICAgICAgaXNsLnVuZGVyUmFpZEJ5ID0gbnVsbDtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuICAgICAgaWYgKCFwQXR0YWNrZXIgJiYgIWFpQXR0YWNrZXIpIHtcbiAgICAgICAgaXNsLnVuZGVyUmFpZEJ5ID0gbnVsbDtcbiAgICAgICAgcmV0dXJuO1xuICAgICAgfVxuXG4gICAgICBpc2wucmFpZFRpY2tUaW1lciAtPSBkdDtcbiAgICAgIGlmIChpc2wucmFpZFRpY2tUaW1lciA8PSAwKSB7XG4gICAgICAgIGlzbC5yYWlkVGlja1RpbWVyID0gSVNMQU5EX1JBSURfVElDS19TRUM7XG4gICAgICAgIGNvbnN0IGF0a093bmVySWQ6IE93bmVySWQgPSBwQXR0YWNrZXIgPyBwQXR0YWNrZXIuaWQgOiBhaUF0dGFja2VyIS5vd25lcklkO1xuICAgICAgICBjb25zdCBhdGtYID0gcEF0dGFja2VyID8gcEF0dGFja2VyLnggOiBhaUF0dGFja2VyIS54O1xuICAgICAgICBjb25zdCBhdGtaID0gcEF0dGFja2VyID8gcEF0dGFja2VyLnogOiBhaUF0dGFja2VyIS56O1xuXG4gICAgICAgIGNvbnN0IGF0a1N0cmVuZ3RoID0gcEF0dGFja2VyID8gdGhpcy5nZXRQbGF5ZXJDb21iYXRQb3dlcihwQXR0YWNrZXIpIDogdGhpcy5nZXRBSUNvbWJhdFBvd2VyKGFpQXR0YWNrZXIhKTtcbiAgICAgICAgY29uc3QgZGVmU3RyZW5ndGggPSB0aGlzLmdldElzbGFuZERlZmVuc2VQb3dlcihpc2wsIGF0a093bmVySWQpO1xuXG4gICAgICAgIGlmIChwQXR0YWNrZXIpIHBBdHRhY2tlci5zaGFrZSA9IE1hdGgubWF4KHBBdHRhY2tlci5zaGFrZSwgMC40KTtcbiAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7XG4gICAgICAgICAgdHlwZTogJ2Nhbm5vbicsXG4gICAgICAgICAgeDogYXRrWCxcbiAgICAgICAgICB6OiBhdGtaLFxuICAgICAgICAgIHR4OiBpc2wueCxcbiAgICAgICAgICB0ejogaXNsLnosXG4gICAgICAgICAgcGxheWVySWQ6IHBBdHRhY2tlciA/IHBBdHRhY2tlci5pZCA6IHVuZGVmaW5lZCxcbiAgICAgICAgfSk7XG5cbiAgICAgICAgLy8gRXhjaGFuZ2UgY2FzdWFsdGllcyBiYXNlZCBvbiBlZmZlY3RpdmUgY29tYmF0IHBvd2VyIChjcmV3ICsgZW5lcmd5ICsgc2F0aXNmYWN0aW9uKVxuICAgICAgICBpZiAoYXRrU3RyZW5ndGggPiBkZWZTdHJlbmd0aCkge1xuICAgICAgICAgIGlzbC5nYXJyaXNvbiA9IE1hdGgubWF4KDAsIGlzbC5nYXJyaXNvbiAtIDEpO1xuICAgICAgICAgIC8vIE9ubHkgdGFrZSBhbiBhdHRhY2tlciBjYXN1YWx0eSBpZiB0aGUgZmlnaHQgaXMgdmVyeSBjbG9zZVxuICAgICAgICAgIGlmIChkZWZTdHJlbmd0aCA+PSBhdGtTdHJlbmd0aCAqIDAuODIgJiYgaXNsLmdhcnJpc29uID4gMCkge1xuICAgICAgICAgICAgaWYgKHBBdHRhY2tlciAmJiBwQXR0YWNrZXIuY3JldyA+IDIpIHBBdHRhY2tlci5jcmV3IC09IDE7XG4gICAgICAgICAgICBlbHNlIGlmIChhaUF0dGFja2VyICYmIGFpQXR0YWNrZXIuY3JldyA+IDIpIGFpQXR0YWNrZXIuY3JldyAtPSAxO1xuICAgICAgICAgIH1cbiAgICAgICAgfSBlbHNlIHtcbiAgICAgICAgICAvLyBEZWZlbmRlciBoYXMgdGhlIHVwcGVyIGhhbmQhXG4gICAgICAgICAgaWYgKHBBdHRhY2tlcikgcEF0dGFja2VyLmNyZXcgPSBNYXRoLm1heCgwLCBwQXR0YWNrZXIuY3JldyAtIDEpO1xuICAgICAgICAgIGVsc2UgYWlBdHRhY2tlciEuY3JldyA9IE1hdGgubWF4KDAsIGFpQXR0YWNrZXIhLmNyZXcgLSAxKTtcbiAgICAgICAgICBpZiAoYXRrU3RyZW5ndGggPj0gZGVmU3RyZW5ndGggKiAwLjgyICYmIGlzbC5nYXJyaXNvbiA+IDEpIHtcbiAgICAgICAgICAgIGlzbC5nYXJyaXNvbiAtPSAxO1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuXG4gICAgICAgIGlmIChwQXR0YWNrZXIpIHBBdHRhY2tlci5lbmVyZ3kgPSBjbGFtcChwQXR0YWNrZXIuZW5lcmd5IC0gMi41LCAwLCAxMDApO1xuICAgICAgICBlbHNlIGFpQXR0YWNrZXIhLmVuZXJneSA9IGNsYW1wKGFpQXR0YWNrZXIhLmVuZXJneSAtIDIuNSwgMCwgMTAwKTtcbiAgICAgICAgaXNsLnJhaWRQcm9ncmVzcyA9IDEgLSBpc2wuZ2Fycmlzb24gLyBNYXRoLm1heCgxLCBpc2wuaW5pdGlhbERlZmVuZGVycyk7XG5cbiAgICAgICAgY29uc3QgcmVtYWluaW5nQ3JldyA9IHBBdHRhY2tlciA/IHBBdHRhY2tlci5jcmV3IDogYWlBdHRhY2tlciEuY3JldztcblxuICAgICAgICAvLyBDaGVjayBBdHRhY2tlciB0b3RhbCBjcmV3IGxvc3MgZmlyc3QhXG4gICAgICAgIGlmIChyZW1haW5pbmdDcmV3IDw9IDApIHtcbiAgICAgICAgICAvLyBTdWNjZXNzZnVsIGRlZmVuc2UhIERlZmVhdGVkIHJhaWRlcnMgZHJvcCBleHRyYSB3ZWFwb25zICYgc3VwcGxpZXMgYW5kIGFyZSBjYXB0dXJlZCBhcyBjcmV3XG4gICAgICAgICAgaXNsLnN0b3JlZFN1cHBsaWVzICs9IDIyO1xuICAgICAgICAgIGlzbC5kcm9wcGVkV2VhcG9ucyArPSAxO1xuICAgICAgICAgIGNvbnN0IGNhcHR1cmVkRGVmID0gTWF0aC5tYXgoMiwgTWF0aC5taW4oNCwgTWF0aC5jZWlsKGlzbC5yYWlkQXR0YWNrZXJTdGFydENyZXcgKiAwLjM1KSkpO1xuICAgICAgICAgIGNvbnN0IGdhcnJpc29uR2FpbiA9IE1hdGgubWF4KDEsIE1hdGguY2VpbChjYXB0dXJlZERlZiAqIDAuNSkpO1xuICAgICAgICAgIGNvbnN0IHNoaXBHYWluID0gTWF0aC5tYXgoMSwgY2FwdHVyZWREZWYgLSBnYXJyaXNvbkdhaW4pO1xuICAgICAgICAgIGlzbC5nYXJyaXNvbiA9IE1hdGgubWluKDE0LCBpc2wuZ2Fycmlzb24gKyBnYXJyaXNvbkdhaW4pO1xuICAgICAgICAgIGlmIChpc2wub3duZXIgPT09IDAgfHwgaXNsLm93bmVyID09PSAxKSB7XG4gICAgICAgICAgICBjb25zdCBkZWZDYXAgPSB0aGlzLnBsYXllcnNbaXNsLm93bmVyXTtcbiAgICAgICAgICAgIGRlZkNhcC5jcmV3ICs9IHNoaXBHYWluO1xuICAgICAgICAgICAgZGVmQ2FwLnByaXNvbmVyc0NhcHR1cmVkICs9IGNhcHR1cmVkRGVmO1xuICAgICAgICAgICAgdGhpcy5zZXRBbGVydChcbiAgICAgICAgICAgICAgZGVmQ2FwLFxuICAgICAgICAgICAgICBgJHtpc2wubmFtZX0gc3VjY2Vzc2Z1bGx5IGRlZmVuZGVkISArJHtjYXB0dXJlZERlZn0gcHJpc29uZXJzIHJlY3J1aXRlZCAmIHN1cHBsaWVzIGRyb3BwZWQgYXQgZG9jayFgLFxuICAgICAgICAgICAgICAnaW5mbycsXG4gICAgICAgICAgICAgIDMuOCxcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgICB0aGlzLmV2ZW50cy5wdXNoKHsgdHlwZTogJ2NvaW4nLCB4OiBpc2wuZG9ja1gsIHo6IGlzbC5kb2NrWiwgcGxheWVySWQ6IGlzbC5vd25lciB9KTtcbiAgICAgICAgICB9IGVsc2UgaWYgKGlzbC5vd25lciA+PSAyKSB7XG4gICAgICAgICAgICBjb25zdCBkZWZBSSA9IHRoaXMuYWlDYXB0YWluc1tpc2wub3duZXIgLSAyXTtcbiAgICAgICAgICAgIGlmIChkZWZBSSAmJiBkZWZBSS5yZXNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICAgICAgICBkZWZBSS5jcmV3ID0gTWF0aC5taW4oZGVmQUkubWF4Q3JldywgZGVmQUkuY3JldyArIHNoaXBHYWluKTtcbiAgICAgICAgICAgIH1cbiAgICAgICAgICB9XG4gICAgICAgICAgaXNsLnVuZGVyUmFpZEJ5ID0gbnVsbDtcbiAgICAgICAgICBpc2wucmFpZFByb2dyZXNzID0gMDtcbiAgICAgICAgICBpZiAocEF0dGFja2VyKSB0aGlzLmhhbmRsZVRvdGFsQ3Jld0xvc3MocEF0dGFja2VyKTtcbiAgICAgICAgICBlbHNlIHRoaXMuaGFuZGxlQUlUb3RhbENyZXdMb3NzKGFpQXR0YWNrZXIhKTtcbiAgICAgICAgICByZXR1cm47XG4gICAgICAgIH1cblxuICAgICAgICAvLyBDaGVjayBBdHRhY2tlciBWaWN0b3J5IChHYXJyaXNvbiBkZWZlYXRlZClcbiAgICAgICAgaWYgKGlzbC5nYXJyaXNvbiA8PSAwKSB7XG4gICAgICAgICAgY29uc3QgcHJldk93bmVyID0gaXNsLm93bmVyO1xuICAgICAgICAgIGNvbnN0IGNhcHR1cmVkUHJpc29uZXJzID0gTWF0aC5tYXgoMiwgTWF0aC5jZWlsKGlzbC5pbml0aWFsRGVmZW5kZXJzICogMC43NSkgKyAxKTtcbiAgICAgICAgICBjb25zdCBzdGF0aW9uID0gTWF0aC5taW4oMywgTWF0aC5tYXgoMSwgTWF0aC5jZWlsKGlzbC5pbml0aWFsRGVmZW5kZXJzICogMC41KSkpO1xuICAgICAgICAgIGNvbnN0IG1pbkVubGFyZ2VkQ3JldyA9IGlzbC5yYWlkQXR0YWNrZXJTdGFydENyZXcgKyBNYXRoLm1heCgxLCBNYXRoLmNlaWwoaXNsLmluaXRpYWxEZWZlbmRlcnMgKiAwLjUpKTtcblxuICAgICAgICAgIGlmIChwQXR0YWNrZXIpIHtcbiAgICAgICAgICAgIGNvbnN0IG5ld0NyZXcgPSBNYXRoLm1heChwQXR0YWNrZXIuY3JldyArIGNhcHR1cmVkUHJpc29uZXJzLCBtaW5FbmxhcmdlZENyZXcpO1xuICAgICAgICAgICAgY29uc3QgbmV0UmVjcnVpdGVkID0gbmV3Q3JldyAtIHBBdHRhY2tlci5jcmV3O1xuICAgICAgICAgICAgcEF0dGFja2VyLmNyZXcgPSBuZXdDcmV3O1xuICAgICAgICAgICAgcEF0dGFja2VyLnByaXNvbmVyc0NhcHR1cmVkICs9IGNhcHR1cmVkUHJpc29uZXJzO1xuICAgICAgICAgICAgaXNsLm93bmVyID0gcEF0dGFja2VyLmlkO1xuICAgICAgICAgICAgaXNsLmdhcnJpc29uID0gc3RhdGlvbjtcbiAgICAgICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgICAgICBpc2wucmFpZFByb2dyZXNzID0gMDtcbiAgICAgICAgICAgIHBBdHRhY2tlci5hY3RpdmVSYWlkSXNsYW5kSWQgPSBudWxsO1xuXG4gICAgICAgICAgICBwQXR0YWNrZXIuZm9vZCArPSBNYXRoLmZsb29yKGlzbC5zdG9yZWRGb29kKTtcbiAgICAgICAgICAgIHBBdHRhY2tlci5kcmlua3MgKz0gTWF0aC5mbG9vcihpc2wuc3RvcmVkRHJpbmtzKTtcbiAgICAgICAgICAgIHBBdHRhY2tlci5zdXBwbGllcyArPSBNYXRoLmZsb29yKGlzbC5zdG9yZWRTdXBwbGllcykgKyAxNTtcbiAgICAgICAgICAgIHBBdHRhY2tlci53ZWFwb25zQm9udXMgKz0gaXNsLmRyb3BwZWRXZWFwb25zO1xuICAgICAgICAgICAgaXNsLnN0b3JlZEZvb2QgPSAwO1xuICAgICAgICAgICAgaXNsLnN0b3JlZERyaW5rcyA9IDA7XG4gICAgICAgICAgICBpc2wuc3RvcmVkU3VwcGxpZXMgPSAwO1xuICAgICAgICAgICAgaXNsLmRyb3BwZWRXZWFwb25zID0gMDtcblxuICAgICAgICAgICAgcEF0dGFja2VyLnNoYWtlID0gMC44NTtcbiAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAndGVycml0b3J5X3NoaWZ0JywgeDogaXNsLngsIHo6IGlzbC56LCBvd25lcjogcEF0dGFja2VyLmlkLCBwbGF5ZXJJZDogcEF0dGFja2VyLmlkIH0pO1xuICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogaXNsLmRvY2tYLCB6OiBpc2wuZG9ja1osIHBsYXllcklkOiBwQXR0YWNrZXIuaWQgfSk7XG4gICAgICAgICAgICB0aGlzLnNldEFsZXJ0KFxuICAgICAgICAgICAgICBwQXR0YWNrZXIsXG4gICAgICAgICAgICAgIGAke2lzbC5uYW1lfSBjYXB0dXJlZCEgKyR7bmV0UmVjcnVpdGVkfSBwcmlzb25lcnMgam9pbmVkIHlvdXIgY3JldyAoJHtzdGF0aW9ufSBnYXJyaXNvbmVkKSFgLFxuICAgICAgICAgICAgICAnaW5mbycsXG4gICAgICAgICAgICAgIDMuNixcbiAgICAgICAgICAgICk7XG4gICAgICAgICAgfSBlbHNlIGlmIChhaUF0dGFja2VyKSB7XG4gICAgICAgICAgICBjb25zdCBuZXdDcmV3ID0gTWF0aC5tYXgoYWlBdHRhY2tlci5jcmV3ICsgY2FwdHVyZWRQcmlzb25lcnMsIG1pbkVubGFyZ2VkQ3Jldyk7XG4gICAgICAgICAgICBhaUF0dGFja2VyLmNyZXcgPSBNYXRoLm1pbihhaUF0dGFja2VyLm1heENyZXcsIG5ld0NyZXcpO1xuICAgICAgICAgICAgaXNsLm93bmVyID0gYWlBdHRhY2tlci5vd25lcklkO1xuICAgICAgICAgICAgaXNsLmdhcnJpc29uID0gc3RhdGlvbjtcbiAgICAgICAgICAgIGlzbC51bmRlclJhaWRCeSA9IG51bGw7XG4gICAgICAgICAgICBpc2wucmFpZFByb2dyZXNzID0gMDtcbiAgICAgICAgICAgIGFpQXR0YWNrZXIuYWN0aXZlUmFpZElzbGFuZElkID0gbnVsbDtcbiAgICAgICAgICAgIGFpQXR0YWNrZXIuZm9vZCArPSBNYXRoLmZsb29yKGlzbC5zdG9yZWRGb29kKTtcbiAgICAgICAgICAgIGFpQXR0YWNrZXIuZHJpbmtzICs9IE1hdGguZmxvb3IoaXNsLnN0b3JlZERyaW5rcyk7XG4gICAgICAgICAgICBhaUF0dGFja2VyLnN1cHBsaWVzICs9IE1hdGguZmxvb3IoaXNsLnN0b3JlZFN1cHBsaWVzKSArIDEyO1xuICAgICAgICAgICAgaXNsLnN0b3JlZEZvb2QgPSAwO1xuICAgICAgICAgICAgaXNsLnN0b3JlZERyaW5rcyA9IDA7XG4gICAgICAgICAgICBpc2wuc3RvcmVkU3VwcGxpZXMgPSAwO1xuICAgICAgICAgICAgaXNsLmRyb3BwZWRXZWFwb25zID0gMDtcbiAgICAgICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAndGVycml0b3J5X3NoaWZ0JywgeDogaXNsLngsIHo6IGlzbC56LCBvd25lcjogYWlBdHRhY2tlci5vd25lcklkIH0pO1xuICAgICAgICAgICAgdGhpcy5ldmVudHMucHVzaCh7IHR5cGU6ICdjb2luJywgeDogaXNsLmRvY2tYLCB6OiBpc2wuZG9ja1ogfSk7XG4gICAgICAgICAgfVxuXG4gICAgICAgICAgaWYgKChwcmV2T3duZXIgPT09IDAgfHwgcHJldk93bmVyID09PSAxKSAmJiBwcmV2T3duZXIgIT09IGF0a093bmVySWQpIHtcbiAgICAgICAgICAgIGNvbnN0IGxvc2VyID0gdGhpcy5wbGF5ZXJzW3ByZXZPd25lcl07XG4gICAgICAgICAgICBsb3Nlci5zaGFrZSA9IDAuNztcbiAgICAgICAgICAgIGNvbnN0IGNhcHRvck5hbWUgPSBwQXR0YWNrZXIgPyBwQXR0YWNrZXIubmFtZSA6IGFpQXR0YWNrZXIhLm5hbWU7XG4gICAgICAgICAgICB0aGlzLnNldEFsZXJ0KGxvc2VyLCBgJHtpc2wubmFtZX0gd2FzIGNhcHR1cmVkIGJ5ICR7Y2FwdG9yTmFtZX0hYCwgJ2RhbmdlcicsIDMuOCk7XG4gICAgICAgICAgfVxuICAgICAgICAgIHRoaXMuY2hlY2tXaW5Db25kaXRpb24oKTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlTW9uc3RlcihtOiBTZWFNb25zdGVyU3RhdGUsIGR0OiBudW1iZXIpOiB2b2lkIHtcbiAgICBtLmJvYlBoYXNlICs9IGR0ICogMi40O1xuICAgIG0uYXR0YWNrQ29vbGRvd24gPSBNYXRoLm1heCgwLCBtLmF0dGFja0Nvb2xkb3duIC0gZHQpO1xuXG4gICAgaWYgKG0uaHAgPD0gMCkge1xuICAgICAgbS5yZXNwYXduVGltZXIgLT0gZHQ7XG4gICAgICBpZiAobS5yZXNwYXduVGltZXIgPD0gMCkge1xuICAgICAgICBtLmhwID0gbS5tYXhIcDtcbiAgICAgICAgbS54ID0gbS5ob21lWDtcbiAgICAgICAgbS56ID0gbS5ob21lWjtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICAvLyBMb29rIGZvciBuZWFyZXN0IGFjdGl2ZSBwbGF5ZXIgaW4gYWdncm8gcmFuZ2VcbiAgICBsZXQgdGFyZ2V0OiBQbGF5ZXJTdGF0ZSB8IG51bGwgPSBudWxsO1xuICAgIGxldCBiZXN0RCA9IE1PTlNURVJfQUdHUk9fUkFOR0U7XG4gICAgZm9yIChsZXQgcGkgPSAwOyBwaSA8IHRoaXMucGxheWVyQ291bnQ7IHBpKyspIHtcbiAgICAgIGNvbnN0IHAgPSB0aGlzLnBsYXllcnNbcGldO1xuICAgICAgY29uc3QgZCA9IGRpc3QyRChtLngsIG0ueiwgcC54LCBwLnopO1xuICAgICAgaWYgKGQgPCBiZXN0RCAmJiBkaXN0MkQocC54LCBwLnosIG0uaG9tZVgsIG0uaG9tZVopIDwgNDgpIHtcbiAgICAgICAgYmVzdEQgPSBkO1xuICAgICAgICB0YXJnZXQgPSBwO1xuICAgICAgfVxuICAgIH1cblxuICAgIGlmICh0YXJnZXQpIHtcbiAgICAgIGNvbnN0IGR4ID0gdGFyZ2V0LnggLSBtLng7XG4gICAgICBjb25zdCBkeiA9IHRhcmdldC56IC0gbS56O1xuICAgICAgY29uc3QgZCA9IE1hdGguaHlwb3QoZHgsIGR6KSB8fCAxO1xuICAgICAgbS55YXcgPSBNYXRoLmF0YW4yKC1keCwgLWR6KTtcbiAgICAgIGlmIChkID4gNS41KSB7XG4gICAgICAgIG0ueCArPSAoZHggLyBkKSAqIDcuMiAqIGR0O1xuICAgICAgICBtLnogKz0gKGR6IC8gZCkgKiA3LjIgKiBkdDtcbiAgICAgIH1cbiAgICAgIGlmIChkIDw9IE1PTlNURVJfSElUX1JBTkdFICYmIG0uYXR0YWNrQ29vbGRvd24gPD0gMCkge1xuICAgICAgICBtLmF0dGFja0Nvb2xkb3duID0gMi40O1xuICAgICAgICB0YXJnZXQuaHAgPSBNYXRoLm1heCgwLCB0YXJnZXQuaHAgLSAxNCk7XG4gICAgICAgIHRhcmdldC5zaGFrZSA9IE1hdGgubWF4KHRhcmdldC5zaGFrZSwgMC43NSk7XG4gICAgICAgIHRoaXMuZXZlbnRzLnB1c2goeyB0eXBlOiAnbW9uc3RlcicsIHg6IG0ueCwgejogbS56LCBwbGF5ZXJJZDogdGFyZ2V0LmlkIH0pO1xuICAgICAgICBjb25zdCBmaXJlS2V5ID0gdGFyZ2V0LmlkID09PSAwID8gJ0UnIDogJ0VudGVyJztcbiAgICAgICAgdGhpcy5zZXRBbGVydCh0YXJnZXQsIGBTZWEgbW9uc3RlciBhdHRhY2tlZCEgRmlyZSBjYW5ub25zIChbJHtmaXJlS2V5fV0pIWAsICdkYW5nZXInLCAyLjQpO1xuICAgICAgICBpZiAodGFyZ2V0LmhwIDw9IDApIHtcbiAgICAgICAgICB0YXJnZXQuaHAgPSA1NTtcbiAgICAgICAgICB0YXJnZXQuY3JldyA9IE1hdGgubWF4KDIsIHRhcmdldC5jcmV3IC0gMSk7XG4gICAgICAgICAgdGFyZ2V0LnggPSBQTEFZRVJfU1RBUlRfWFt0YXJnZXQuaWRdO1xuICAgICAgICAgIHRhcmdldC56ID0gdGFyZ2V0LmlkID09PSAwID8gNCA6IC00O1xuICAgICAgICB9XG4gICAgICB9XG4gICAgfSBlbHNlIHtcbiAgICAgIG0ucGF0cm9sQW5nbGUgKz0gZHQgKiAwLjM4O1xuICAgICAgY29uc3QgdHggPSBtLmhvbWVYICsgTWF0aC5jb3MobS5wYXRyb2xBbmdsZSkgKiAxODtcbiAgICAgIGNvbnN0IHR6ID0gbS5ob21lWiArIE1hdGguc2luKG0ucGF0cm9sQW5nbGUpICogMTg7XG4gICAgICBjb25zdCBkeCA9IHR4IC0gbS54O1xuICAgICAgY29uc3QgZHogPSB0eiAtIG0uejtcbiAgICAgIG0ueWF3ID0gTWF0aC5hdGFuMigtZHgsIC1keik7XG4gICAgICBtLnggKz0gZHggKiBkdCAqIDAuOTtcbiAgICAgIG0ueiArPSBkeiAqIGR0ICogMC45O1xuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgdXBkYXRlQ29udGV4dFByb21wdChwOiBQbGF5ZXJTdGF0ZSk6IHZvaWQge1xuICAgIGNvbnN0IGtSYWlkID0gcC5pZCA9PT0gMCA/ICdFJyA6ICdFbnRlcic7XG4gICAgY29uc3Qga1RyYWRlID0gcC5pZCA9PT0gMCA/ICdUJyA6ICdQJztcbiAgICBjb25zdCBrU2VjID0gcC5pZCA9PT0gMCA/ICdRJyA6ICcvJztcbiAgICBjb25zdCByaXZhbCA9IHRoaXMucGxheWVyc1twLmlkID09PSAwID8gMSA6IDBdO1xuXG4gICAgaWYgKHAuYWN0aXZlUmFpZElzbGFuZElkICE9PSBudWxsKSB7XG4gICAgICBwLmNvbnRleHRQcm9tcHQgPSBgWyR7a1NlY31dIFJldHJlYXQgZnJvbSBSYWlkYDtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCB0cmVhc3VyZURvY2sgPSB0aGlzLm5lYXJlc3RUcmVhc3VyZURvY2socCk7XG4gICAgaWYgKHRyZWFzdXJlRG9jaykge1xuICAgICAgaWYgKHRyZWFzdXJlRG9jay5sb290ZWQpIHtcbiAgICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYCR7dHJlYXN1cmVEb2NrLm5hbWV9IChMb290ZWQpYDtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIHAuY29udGV4dFByb21wdCA9IGAke3RyZWFzdXJlRG9jay5uYW1lfSAoSGlkZGVuIFRyZWFzdXJlKTogWyR7a1RyYWRlfV0gQ29sbGVjdCBUcmVhc3VyZSAmIEFydGlmYWN0IWA7XG4gICAgICB9XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgY29uc3QgZG9jayA9IHRoaXMubmVhcmVzdERvY2socCk7XG4gICAgaWYgKGRvY2spIHtcbiAgICAgIGlmIChkb2NrLm93bmVyID09PSBwLmlkKSB7XG4gICAgICAgIGNvbnN0IHVwZ0Nvc3QgPSBVUEdSQURFX0JBU0VfQ09TVCAqIHAuc3BlZWRMZXZlbDtcbiAgICAgICAgY29uc3QgdXBnVGV4dCA9IHAuc3BlZWRMZXZlbCA8IDQgPyBgIHwgWyR7a1NlY31dIFVwZ3JhZGUgU3BlZWQgKCR7dXBnQ29zdH0pYCA6ICcnO1xuICAgICAgICBwLmNvbnRleHRQcm9tcHQgPSBgJHtkb2NrLm5hbWV9OiBbJHtrVHJhZGV9XSBDb2xsZWN0ICYgR2Fycmlzb24gKCsyKSR7dXBnVGV4dH1gO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAoZG9jay5vd25lciA9PT0gLTEgJiYgZG9jay5nYXJyaXNvbiA9PT0gMCkge1xuICAgICAgICBwLmNvbnRleHRQcm9tcHQgPSBgJHtkb2NrLm5hbWV9IChOZXV0cmFsKTogWyR7a1JhaWR9XSBDYXB0dXJlIC8gQ29sb25pemVgO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBwLmNvbnRleHRQcm9tcHQgPSBgJHtkb2NrLm5hbWV9IChHYXJyaXNvbjogJHtkb2NrLmdhcnJpc29ufSk6IFske2tSYWlkfV0gU3RhcnQgUmFpZCFgO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGNvbnN0IG1lcmNoYW50ID0gdGhpcy5uZWFyZXN0TWVyY2hhbnQocCk7XG4gICAgaWYgKG1lcmNoYW50KSB7XG4gICAgICBpZiAobWVyY2hhbnQudHJhZGVDb29sZG93bnNbcC5pZF0gPiAwKSB7XG4gICAgICAgIHAuY29udGV4dFByb21wdCA9IGBNZXJjaGFudCAke21lcmNoYW50Lm5hbWV9OiBSZXN0b2NraW5nICgke01hdGguY2VpbChtZXJjaGFudC50cmFkZUNvb2xkb3duc1twLmlkXSl9cylgO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgY29uc3QgZGVhbCA9IHRoaXMuZGVzY3JpYmVNZXJjaGFudFRyYWRlKHAsIG1lcmNoYW50KTtcbiAgICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYE1lcmNoYW50ICR7bWVyY2hhbnQubmFtZX06IFske2tUcmFkZX1dICR7ZGVhbC5wcm9tcHR9YDtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBrTG9jayA9IHAuaWQgPT09IDAgPyAnRycgOiAnTyc7XG4gICAgY29uc3QgZm9ybWF0U2hpcENvbWJhdCA9IChkaXN0OiBudW1iZXIpOiBzdHJpbmcgPT4ge1xuICAgICAgaWYgKGRpc3QgPD0gQk9BUkRJTkdfUkFOR0UpIHtcbiAgICAgICAgaWYgKHAuYm9hcmRpbmdDb29sZG93biA8PSAwKSByZXR1cm4gYFske2tSYWlkfV0gQm9hcmQgJiBDYXB0dXJlIWA7XG4gICAgICAgIGlmIChwLmNhbm5vbkNvb2xkb3duIDw9IDApIHJldHVybiBgWyR7a1JhaWR9XSBCcm9hZHNpZGUgKEJvYXJkICR7TWF0aC5jZWlsKHAuYm9hcmRpbmdDb29sZG93bil9cylgO1xuICAgICAgICByZXR1cm4gYFJlbG9hZGluZyAoJHtwLmNhbm5vbkNvb2xkb3duLnRvRml4ZWQoMSl9cykgXHUyMDIyIEJvYXJkICgke01hdGguY2VpbChwLmJvYXJkaW5nQ29vbGRvd24pfXMpYDtcbiAgICAgIH1cbiAgICAgIGlmIChkaXN0IDw9IENBTk5PTl9SQU5HRSkge1xuICAgICAgICByZXR1cm4gcC5jYW5ub25Db29sZG93biA+IDBcbiAgICAgICAgICA/IGBDYW5ub25zIFJlbG9hZGluZyAoJHtwLmNhbm5vbkNvb2xkb3duLnRvRml4ZWQoMSl9cylgXG4gICAgICAgICAgOiBgWyR7a1JhaWR9XSBCcm9hZHNpZGVgO1xuICAgICAgfVxuICAgICAgcmV0dXJuICdTYWlsIGNsb3NlciB0byBmaXJlJztcbiAgICB9O1xuXG4gICAgY29uc3QgbG9ja2VkID0gdGhpcy5nZXRMb2NrZWRUYXJnZXRJbmZvKHApO1xuICAgIGlmIChsb2NrZWQpIHtcbiAgICAgIGNvbnN0IGNvbWJhdFN0ciA9IGZvcm1hdFNoaXBDb21iYXQobG9ja2VkLmRpc3QpO1xuICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYExPQ0tFRDogJHtsb2NrZWQubmFtZX0gKEhQICR7TWF0aC5yb3VuZChsb2NrZWQuaHApfSBcdTIwMjIgQ3JldyAke2xvY2tlZC5jcmV3fSkgXHUyMDE0ICR7Y29tYmF0U3RyfSB8IFske2tMb2NrfV0gVW5sb2NrYDtcbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBpZiAodGhpcy5wbGF5ZXJDb3VudCA9PT0gMikge1xuICAgICAgY29uc3QgcmQgPSBkaXN0MkQocC54LCBwLnosIHJpdmFsLngsIHJpdmFsLnopO1xuICAgICAgaWYgKHJkIDw9IFRSQURFX1JBTkdFKSB7XG4gICAgICAgIGNvbnN0IGRlYWwgPSB0aGlzLmRlc2NyaWJlUml2YWxUcmFkZShwLCByaXZhbCk7XG4gICAgICAgIGNvbnN0IHRyYWRlU3RyID1cbiAgICAgICAgICBwLnRyYWRlQ29vbGRvd24gPiAwXG4gICAgICAgICAgICA/IGBUcmFkZSAoJHtNYXRoLmNlaWwocC50cmFkZUNvb2xkb3duKX1zKWBcbiAgICAgICAgICAgIDogYFske2tUcmFkZX1dICR7ZGVhbC5wcm9tcHR9YDtcbiAgICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYFJpdmFsIFNoaXA6ICR7dHJhZGVTdHJ9IHwgJHtmb3JtYXRTaGlwQ29tYmF0KHJkKX0gfCBbJHtrTG9ja31dIExvY2tgO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgICBpZiAocmQgPD0gQ0FOTk9OX1JBTkdFKSB7XG4gICAgICAgIHAuY29udGV4dFByb21wdCA9IGBSaXZhbCBpbiBSYW5nZTogJHtmb3JtYXRTaGlwQ29tYmF0KHJkKX0gfCBbJHtrTG9ja31dIExvY2tgO1xuICAgICAgICByZXR1cm47XG4gICAgICB9XG4gICAgfVxuXG4gICAgY29uc3QgbmVhckFJID0gdGhpcy5uZWFyZXN0QUkocC54LCBwLnosIENBTk5PTl9SQU5HRSk7XG4gICAgaWYgKG5lYXJBSSkge1xuICAgICAgY29uc3QgYWQgPSBkaXN0MkQocC54LCBwLnosIG5lYXJBSS54LCBuZWFyQUkueik7XG4gICAgICBjb25zdCBjb21iYXRTdHIgPSBmb3JtYXRTaGlwQ29tYmF0KGFkKTtcbiAgICAgIGlmIChhZCA8PSBUUkFERV9SQU5HRSkge1xuICAgICAgICBjb25zdCB0cmFkZVN0ciA9IHAudHJhZGVDb29sZG93biA+IDAgPyBgVHJhZGUgKCR7TWF0aC5jZWlsKHAudHJhZGVDb29sZG93bil9cylgIDogYFske2tUcmFkZX1dIFRyYWRlYDtcbiAgICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYCR7bmVhckFJLm5hbWV9IChDcmV3ICR7bmVhckFJLmNyZXd9KTogJHt0cmFkZVN0cn0gfCAke2NvbWJhdFN0cn0gfCBbJHtrTG9ja31dIExvY2tgO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcC5jb250ZXh0UHJvbXB0ID0gYCR7bmVhckFJLm5hbWV9IChDcmV3ICR7bmVhckFJLmNyZXd9KTogJHtjb21iYXRTdHJ9IHwgWyR7a0xvY2t9XSBMb2NrYDtcbiAgICAgIH1cbiAgICAgIHJldHVybjtcbiAgICB9XG5cbiAgICBjb25zdCBsb2NrYWJsZUFJID0gdGhpcy5uZWFyZXN0QUkocC54LCBwLnosIExPQ0tfT05fUkFOR0UpO1xuICAgIGlmIChsb2NrYWJsZUFJKSB7XG4gICAgICBwLmNvbnRleHRQcm9tcHQgPSBgJHtsb2NrYWJsZUFJLm5hbWV9IHNwb3R0ZWQ6IFske2tMb2NrfV0gTG9jayBUYXJnZXQgZm9yIENsb3NlIFJhaWRgO1xuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGZvciAoY29uc3QgbSBvZiB0aGlzLm1vbnN0ZXJzKSB7XG4gICAgICBpZiAobS5ocCA+IDAgJiYgZGlzdDJEKHAueCwgcC56LCBtLngsIG0ueikgPD0gQ0FOTk9OX1JBTkdFICsgNCkge1xuICAgICAgICBwLmNvbnRleHRQcm9tcHQgPVxuICAgICAgICAgIHAuY2Fubm9uQ29vbGRvd24gPiAwXG4gICAgICAgICAgICA/IGBTZWEgTW9uc3RlcjogQ2Fubm9ucyBSZWxvYWRpbmcgKCR7cC5jYW5ub25Db29sZG93bi50b0ZpeGVkKDEpfXMpLi4uYFxuICAgICAgICAgICAgOiBgU2VhIE1vbnN0ZXI6IFske2tSYWlkfV0gRmlyZSBDYW5ub25zIWA7XG4gICAgICAgIHJldHVybjtcbiAgICAgIH1cbiAgICB9XG5cbiAgICBwLmNvbnRleHRQcm9tcHQgPSAnJztcbiAgfVxuXG4gIHByaXZhdGUgY2hlY2tXaW5Db25kaXRpb24oKTogdm9pZCB7XG4gICAgaWYgKHRoaXMuc2NyZWVuICE9PSAncGxheWluZycpIHJldHVybjtcbiAgICBjb25zdCBjMCA9IHRoaXMuZ2V0T3duZWRJc2xhbmRDb3VudCgwKTtcbiAgICBjb25zdCBjMSA9IHRoaXMucGxheWVyQ291bnQgPT09IDIgPyB0aGlzLmdldE93bmVkSXNsYW5kQ291bnQoMSkgOiAwO1xuICAgIGlmIChjMCA+PSBJU0xBTkRTX1RPX1dJTikge1xuICAgICAgdGhpcy5zY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgICAgdGhpcy53aW5uZXJJZCA9IDA7XG4gICAgICB0aGlzLndpblJlYXNvbiA9IGAke3RoaXMucGxheWVyc1swXS5uYW1lfSBjb25xdWVyZWQgJHtjMH0gaXNsYW5kcyBhbmQgZm9yZ2VkIGEgbWFyaXRpbWUgZW1waXJlIWA7XG4gICAgfSBlbHNlIGlmICh0aGlzLnBsYXllckNvdW50ID09PSAyICYmIGMxID49IElTTEFORFNfVE9fV0lOKSB7XG4gICAgICB0aGlzLnNjcmVlbiA9ICdnYW1lb3Zlcic7XG4gICAgICB0aGlzLndpbm5lcklkID0gMTtcbiAgICAgIHRoaXMud2luUmVhc29uID0gYCR7dGhpcy5wbGF5ZXJzWzFdLm5hbWV9IGNvbnF1ZXJlZCAke2MxfSBpc2xhbmRzIGFuZCBmb3JnZWQgYSBtYXJpdGltZSBlbXBpcmUhYDtcbiAgICB9IGVsc2Uge1xuICAgICAgZm9yIChjb25zdCBhaSBvZiB0aGlzLmFpQ2FwdGFpbnMpIHtcbiAgICAgICAgY29uc3QgY2FpID0gdGhpcy5nZXRPd25lZElzbGFuZENvdW50KGFpLm93bmVySWQpO1xuICAgICAgICBpZiAoY2FpID49IElTTEFORFNfVE9fV0lOKSB7XG4gICAgICAgICAgdGhpcy5zY3JlZW4gPSAnZ2FtZW92ZXInO1xuICAgICAgICAgIHRoaXMud2lubmVySWQgPSBhaS5vd25lcklkO1xuICAgICAgICAgIHRoaXMud2luUmVhc29uID0gYCR7YWkubmFtZX0gY29ucXVlcmVkICR7Y2FpfSBpc2xhbmRzIGFuZCBzZWl6ZWQgdGhlIG1hcml0aW1lIGVtcGlyZSFgO1xuICAgICAgICAgIHJldHVybjtcbiAgICAgICAgfVxuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgZmluaXNoQnlUaW1lcigpOiB2b2lkIHtcbiAgICBjb25zdCBzMCA9IHRoaXMuZ2V0SW1wZXJpYWxTY29yZSgwKTtcbiAgICB0aGlzLnNjcmVlbiA9ICdnYW1lb3Zlcic7XG5cbiAgICBpZiAodGhpcy5wbGF5ZXJDb3VudCA9PT0gMSkge1xuICAgICAgbGV0IGJlc3RBaTogQUlDYXB0YWluU3RhdGUgfCBudWxsID0gbnVsbDtcbiAgICAgIGxldCBiZXN0QWlTY29yZSA9IC0xO1xuICAgICAgZm9yIChjb25zdCBhaSBvZiB0aGlzLmFpQ2FwdGFpbnMpIHtcbiAgICAgICAgY29uc3Qgc2MgPSB0aGlzLmdldEFJSW1wZXJpYWxTY29yZShhaSk7XG4gICAgICAgIGlmIChzYyA+IGJlc3RBaVNjb3JlKSB7XG4gICAgICAgICAgYmVzdEFpU2NvcmUgPSBzYztcbiAgICAgICAgICBiZXN0QWkgPSBhaTtcbiAgICAgICAgfVxuICAgICAgfVxuICAgICAgaWYgKCFiZXN0QWkgfHwgczAgPiBiZXN0QWlTY29yZSkge1xuICAgICAgICB0aGlzLndpbm5lcklkID0gMDtcbiAgICAgICAgdGhpcy53aW5SZWFzb24gPSBiZXN0QWlcbiAgICAgICAgICA/IGBUaW1lJ3MgdXAhICR7dGhpcy5wbGF5ZXJzWzBdLm5hbWV9IGFjaGlldmVkIHRoZSBoaWdoZXN0IEVtcGlyZSBTY29yZSAoJHtzMH0gdnMgJHtiZXN0QWkubmFtZX0ncyAke2Jlc3RBaVNjb3JlfSkuYFxuICAgICAgICAgIDogYFRpbWUncyB1cCEgJHt0aGlzLnBsYXllcnNbMF0ubmFtZX0gZm9yZ2VkIGEgbWFyaXRpbWUgZW1waXJlIHdpdGggJHtzMH0gRW1waXJlIFNjb3JlLmA7XG4gICAgICB9IGVsc2UgaWYgKGJlc3RBaVNjb3JlID4gczApIHtcbiAgICAgICAgdGhpcy53aW5uZXJJZCA9IGJlc3RBaS5vd25lcklkO1xuICAgICAgICB0aGlzLndpblJlYXNvbiA9IGBUaW1lJ3MgdXAhICR7YmVzdEFpLm5hbWV9IGFjaGlldmVkIHRoZSBoaWdoZXN0IEVtcGlyZSBTY29yZSAoJHtiZXN0QWlTY29yZX0gdnMgJHtzMH0pLmA7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB0aGlzLndpbm5lcklkID0gLTE7XG4gICAgICAgIHRoaXMud2luUmVhc29uID0gYFRpbWUncyB1cCEgJHt0aGlzLnBsYXllcnNbMF0ubmFtZX0gYW5kICR7YmVzdEFpLm5hbWV9IHRpZWQgd2l0aCBhbiBlcXVhbCBFbXBpcmUgU2NvcmUgKCR7czB9KS5gO1xuICAgICAgfVxuICAgICAgcmV0dXJuO1xuICAgIH1cblxuICAgIGNvbnN0IHMxID0gdGhpcy5nZXRJbXBlcmlhbFNjb3JlKDEpO1xuICAgIGlmIChzMCA+IHMxKSB7XG4gICAgICB0aGlzLndpbm5lcklkID0gMDtcbiAgICAgIHRoaXMud2luUmVhc29uID0gYFRpbWUncyB1cCEgJHt0aGlzLnBsYXllcnNbMF0ubmFtZX0gYWNoaWV2ZWQgdGhlIGhpZ2hlc3QgRW1waXJlIFNjb3JlICgke3MwfSAtICR7czF9KS5gO1xuICAgIH0gZWxzZSBpZiAoczEgPiBzMCkge1xuICAgICAgdGhpcy53aW5uZXJJZCA9IDE7XG4gICAgICB0aGlzLndpblJlYXNvbiA9IGBUaW1lJ3MgdXAhICR7dGhpcy5wbGF5ZXJzWzFdLm5hbWV9IGFjaGlldmVkIHRoZSBoaWdoZXN0IEVtcGlyZSBTY29yZSAoJHtzMX0gLSAke3MwfSkuYDtcbiAgICB9IGVsc2Uge1xuICAgICAgdGhpcy53aW5uZXJJZCA9IC0xO1xuICAgICAgdGhpcy53aW5SZWFzb24gPSBgVGltZSdzIHVwISBCb3RoIGNhcHRhaW5zIHRpZWQgd2l0aCBhbiBlcXVhbCBFbXBpcmUgU2NvcmUgKCR7czB9IC0gJHtzMX0pLmA7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIGdldFNuYXBzaG90KCk6IEdhbWVTbmFwc2hvdCB7XG4gICAgY29uc3QgcDAgPSB0aGlzLnBsYXllcnNbMF07XG4gICAgY29uc3QgcDEgPSB0aGlzLnBsYXllcnNbMV07XG4gICAgY29uc3QgaTAgPSB0aGlzLmdldE93bmVkSXNsYW5kQ291bnQoMCk7XG4gICAgY29uc3QgaTEgPSB0aGlzLnBsYXllckNvdW50ID09PSAyID8gdGhpcy5nZXRPd25lZElzbGFuZENvdW50KDEpIDogMDtcbiAgICBjb25zdCBlMCA9IHRoaXMuZ2V0UGxheWVyRXNjb3J0cygwKS5sZW5ndGg7XG4gICAgY29uc3QgZTEgPSB0aGlzLnBsYXllckNvdW50ID09PSAyID8gdGhpcy5nZXRQbGF5ZXJFc2NvcnRzKDEpLmxlbmd0aCA6IDA7XG4gICAgcmV0dXJuIHtcbiAgICAgIHNjcmVlbjogdGhpcy5zY3JlZW4sXG4gICAgICBwbGF5ZXJDb3VudDogdGhpcy5wbGF5ZXJDb3VudCxcbiAgICAgIHRpbWVSZW1haW5pbmc6IE1hdGguY2VpbCh0aGlzLnRpbWVSZW1haW5pbmcpLFxuICAgICAgc2NvcmU6IHRoaXMuZ2V0SW1wZXJpYWxTY29yZSgwKSxcbiAgICAgIGxpdmVzOiBwMC5jcmV3LFxuICAgICAgd2lubmVySWQ6IHRoaXMud2lubmVySWQsXG4gICAgICB3aW5SZWFzb246IHRoaXMud2luUmVhc29uLFxuICAgICAgZGlmZmljdWx0eTogdGhpcy5kaWZmaWN1bHR5LFxuICAgICAgYWlDb3VudDogdGhpcy5haUNvdW50LFxuICAgICAgc3dlbGxJbnRlbnNpdHk6IE1hdGgucm91bmQodGhpcy5zd2VsbEludGVuc2l0eSAqIDEwMCkgLyAxMDAsXG4gICAgICBwbGF5ZXI6IHtcbiAgICAgICAgeDogTWF0aC5yb3VuZChwMC54ICogMTApIC8gMTAsXG4gICAgICAgIHo6IE1hdGgucm91bmQocDAueiAqIDEwKSAvIDEwLFxuICAgICAgICBocDogTWF0aC5yb3VuZChwMC5ocCksXG4gICAgICAgIGNyZXc6IHAwLmNyZXcsXG4gICAgICAgIGlzbGFuZHM6IGkwLFxuICAgICAgICBnb2xkOiBNYXRoLmZsb29yKHAwLmdvbGQpLFxuICAgICAgICBlc2NvcnRzOiBlMCxcbiAgICAgIH0sXG4gICAgICBwbGF5ZXJzOiBbXG4gICAgICAgIHtcbiAgICAgICAgICBuYW1lOiBwMC5uYW1lLFxuICAgICAgICAgIHg6IE1hdGgucm91bmQocDAueCAqIDEwKSAvIDEwLFxuICAgICAgICAgIHo6IE1hdGgucm91bmQocDAueiAqIDEwKSAvIDEwLFxuICAgICAgICAgIGhwOiBNYXRoLnJvdW5kKHAwLmhwKSxcbiAgICAgICAgICBtYXhIcDogTWF0aC5yb3VuZChwMC5tYXhIcCksXG4gICAgICAgICAgY3JldzogcDAuY3JldyxcbiAgICAgICAgICBlbmVyZ3k6IE1hdGgucm91bmQocDAuZW5lcmd5KSxcbiAgICAgICAgICBzYXRpc2ZhY3Rpb246IE1hdGgucm91bmQocDAuc2F0aXNmYWN0aW9uKSxcbiAgICAgICAgICBmb29kOiBNYXRoLmZsb29yKHAwLmZvb2QpLFxuICAgICAgICAgIGRyaW5rczogTWF0aC5mbG9vcihwMC5kcmlua3MpLFxuICAgICAgICAgIHN1cHBsaWVzOiBNYXRoLmZsb29yKHAwLnN1cHBsaWVzKSxcbiAgICAgICAgICBnb2xkOiBNYXRoLmZsb29yKHAwLmdvbGQpLFxuICAgICAgICAgIHNwZWVkTGV2ZWw6IHAwLnNwZWVkTGV2ZWwsXG4gICAgICAgICAgaXNsYW5kczogaTAsXG4gICAgICAgICAgZXNjb3J0czogZTAsXG4gICAgICAgICAgbG9ja2VkVGFyZ2V0T3duZXJJZDogcDAubG9ja2VkVGFyZ2V0T3duZXJJZCxcbiAgICAgICAgICByZXBhaXJpbmc6IHAwLnJlcGFpcmluZyxcbiAgICAgICAgICByYWlkaW5nOiBwMC5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwsXG4gICAgICAgICAgdHJhZGVzQ29tcGxldGVkOiBwMC50cmFkZXNDb21wbGV0ZWQsXG4gICAgICAgICAgdHJlYXN1cmVHb2xkOiBwMC50cmVhc3VyZUdvbGQsXG4gICAgICAgICAgYXJ0aWZhY3RzOiBwMC5hcnRpZmFjdHMuc2xpY2UoKSxcbiAgICAgICAgICBjb250ZXh0UHJvbXB0OiBwMC5jb250ZXh0UHJvbXB0LFxuICAgICAgICAgIGNhbm5vbkNvb2xkb3duOiBNYXRoLnJvdW5kKHAwLmNhbm5vbkNvb2xkb3duICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBjYW5ub25Db29sZG93bk1heDogcDAuY2Fubm9uQ29vbGRvd25NYXgsXG4gICAgICAgICAgYm9hcmRpbmdDb29sZG93bjogTWF0aC5yb3VuZChwMC5ib2FyZGluZ0Nvb2xkb3duICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBpblN0b3JtOiBwMC5pblN0b3JtSW50ZW5zaXR5ID4gMC4xNSxcbiAgICAgICAgICBzdG9ybUludGVuc2l0eTogTWF0aC5yb3VuZChwMC5pblN0b3JtSW50ZW5zaXR5ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBzdG9ybVdpbmRBbGlnbjogTWF0aC5yb3VuZChwMC5zdG9ybVdpbmRBbGlnbiAqIDEwMCkgLyAxMDAsXG4gICAgICAgIH0sXG4gICAgICAgIHtcbiAgICAgICAgICBuYW1lOiBwMS5uYW1lLFxuICAgICAgICAgIHg6IE1hdGgucm91bmQocDEueCAqIDEwKSAvIDEwLFxuICAgICAgICAgIHo6IE1hdGgucm91bmQocDEueiAqIDEwKSAvIDEwLFxuICAgICAgICAgIGhwOiBNYXRoLnJvdW5kKHAxLmhwKSxcbiAgICAgICAgICBtYXhIcDogTWF0aC5yb3VuZChwMS5tYXhIcCksXG4gICAgICAgICAgY3JldzogcDEuY3JldyxcbiAgICAgICAgICBlbmVyZ3k6IE1hdGgucm91bmQocDEuZW5lcmd5KSxcbiAgICAgICAgICBzYXRpc2ZhY3Rpb246IE1hdGgucm91bmQocDEuc2F0aXNmYWN0aW9uKSxcbiAgICAgICAgICBmb29kOiBNYXRoLmZsb29yKHAxLmZvb2QpLFxuICAgICAgICAgIGRyaW5rczogTWF0aC5mbG9vcihwMS5kcmlua3MpLFxuICAgICAgICAgIHN1cHBsaWVzOiBNYXRoLmZsb29yKHAxLnN1cHBsaWVzKSxcbiAgICAgICAgICBnb2xkOiBNYXRoLmZsb29yKHAxLmdvbGQpLFxuICAgICAgICAgIHNwZWVkTGV2ZWw6IHAxLnNwZWVkTGV2ZWwsXG4gICAgICAgICAgaXNsYW5kczogaTEsXG4gICAgICAgICAgZXNjb3J0czogZTEsXG4gICAgICAgICAgbG9ja2VkVGFyZ2V0T3duZXJJZDogcDEubG9ja2VkVGFyZ2V0T3duZXJJZCxcbiAgICAgICAgICByZXBhaXJpbmc6IHAxLnJlcGFpcmluZyxcbiAgICAgICAgICByYWlkaW5nOiBwMS5hY3RpdmVSYWlkSXNsYW5kSWQgIT09IG51bGwsXG4gICAgICAgICAgdHJhZGVzQ29tcGxldGVkOiBwMS50cmFkZXNDb21wbGV0ZWQsXG4gICAgICAgICAgdHJlYXN1cmVHb2xkOiBwMS50cmVhc3VyZUdvbGQsXG4gICAgICAgICAgYXJ0aWZhY3RzOiBwMS5hcnRpZmFjdHMuc2xpY2UoKSxcbiAgICAgICAgICBjb250ZXh0UHJvbXB0OiBwMS5jb250ZXh0UHJvbXB0LFxuICAgICAgICAgIGNhbm5vbkNvb2xkb3duOiBNYXRoLnJvdW5kKHAxLmNhbm5vbkNvb2xkb3duICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBjYW5ub25Db29sZG93bk1heDogcDEuY2Fubm9uQ29vbGRvd25NYXgsXG4gICAgICAgICAgYm9hcmRpbmdDb29sZG93bjogTWF0aC5yb3VuZChwMS5ib2FyZGluZ0Nvb2xkb3duICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBpblN0b3JtOiBwMS5pblN0b3JtSW50ZW5zaXR5ID4gMC4xNSxcbiAgICAgICAgICBzdG9ybUludGVuc2l0eTogTWF0aC5yb3VuZChwMS5pblN0b3JtSW50ZW5zaXR5ICogMTAwKSAvIDEwMCxcbiAgICAgICAgICBzdG9ybVdpbmRBbGlnbjogTWF0aC5yb3VuZChwMS5zdG9ybVdpbmRBbGlnbiAqIDEwMCkgLyAxMDAsXG4gICAgICAgIH0sXG4gICAgICBdLFxuICAgICAgZXNjb3J0czogdGhpcy5lc2NvcnRzXG4gICAgICAgIC5maWx0ZXIoKGUpID0+IGUuaHAgPiAwKVxuICAgICAgICAubWFwKChlKSA9PiAoe1xuICAgICAgICAgIGlkOiBlLmlkLFxuICAgICAgICAgIG93bmVySWQ6IGUub3duZXJJZCxcbiAgICAgICAgICBuYW1lOiBlLm5hbWUsXG4gICAgICAgICAgeDogTWF0aC5yb3VuZChlLnggKiAxMCkgLyAxMCxcbiAgICAgICAgICB6OiBNYXRoLnJvdW5kKGUueiAqIDEwKSAvIDEwLFxuICAgICAgICAgIGhwOiBNYXRoLnJvdW5kKGUuaHApLFxuICAgICAgICAgIGNyZXc6IGUuY3JldyxcbiAgICAgICAgfSkpLFxuICAgICAgYWlDYXB0YWluczogdGhpcy5haUNhcHRhaW5zLm1hcCgoYWkpID0+ICh7XG4gICAgICAgIGlkOiBhaS5pZCxcbiAgICAgICAgb3duZXJJZDogYWkub3duZXJJZCxcbiAgICAgICAgbmFtZTogYWkubmFtZSxcbiAgICAgICAgdGllcjogYWkudGllcixcbiAgICAgICAgeDogTWF0aC5yb3VuZChhaS54ICogMTApIC8gMTAsXG4gICAgICAgIHo6IE1hdGgucm91bmQoYWkueiAqIDEwKSAvIDEwLFxuICAgICAgICBocDogTWF0aC5yb3VuZChhaS5ocCksXG4gICAgICAgIGNyZXc6IGFpLmNyZXcsXG4gICAgICAgIGlzbGFuZHM6IHRoaXMuZ2V0T3duZWRJc2xhbmRDb3VudChhaS5vd25lcklkKSxcbiAgICAgICAgZXNjb3J0czogdGhpcy5nZXRFc2NvcnRzQnlPd25lcihhaS5vd25lcklkKS5sZW5ndGgsXG4gICAgICAgIGNvbG9yQ3NzOiBhaS5jb2xvckNzcyxcbiAgICAgICAgdGFyZ2V0VHlwZTogYWkudGFyZ2V0VHlwZSxcbiAgICAgIH0pKSxcbiAgICAgIGlzbGFuZHM6IHRoaXMuaXNsYW5kcy5tYXAoKGlzbCkgPT4gKHtcbiAgICAgICAgaWQ6IGlzbC5pZCxcbiAgICAgICAgbmFtZTogaXNsLm5hbWUsXG4gICAgICAgIG93bmVyOiBpc2wub3duZXIsXG4gICAgICAgIGdhcnJpc29uOiBpc2wuZ2Fycmlzb24sXG4gICAgICB9KSksXG4gICAgICB0cmVhc3VyZUlzbGFuZHM6IHRoaXMudHJlYXN1cmVJc2xhbmRzLm1hcCgodGkpID0+ICh7XG4gICAgICAgIGlkOiB0aS5pZCxcbiAgICAgICAgbmFtZTogdGkubmFtZSxcbiAgICAgICAgeDogdGkueCxcbiAgICAgICAgejogdGkueixcbiAgICAgICAgZGlzY292ZXJlZDogdGkuZGlzY292ZXJlZCxcbiAgICAgICAgbG9vdGVkOiB0aS5sb290ZWQsXG4gICAgICAgIGxvb3RlZEJ5OiB0aS5sb290ZWRCeSxcbiAgICAgICAgYXJ0aWZhY3RJZDogdGkuYXJ0aWZhY3RJZCxcbiAgICAgIH0pKSxcbiAgICAgIG1lcmNoYW50czogdGhpcy5tZXJjaGFudHMubWFwKChtcykgPT4gKHtcbiAgICAgICAgaWQ6IG1zLmlkLFxuICAgICAgICBuYW1lOiBtcy5uYW1lLFxuICAgICAgICB4OiBNYXRoLnJvdW5kKG1zLnggKiAxMCkgLyAxMCxcbiAgICAgICAgejogTWF0aC5yb3VuZChtcy56ICogMTApIC8gMTAsXG4gICAgICAgIGNyZXc6IG1zLmNyZXcsXG4gICAgICAgIG9mZmVyVHlwZTogbXMub2ZmZXJUeXBlLFxuICAgICAgfSkpLFxuICAgICAgc3Rvcm1zOiB0aGlzLnN0b3Jtcy5tYXAoKHMpID0+ICh7XG4gICAgICAgIGlkOiBzLmlkLFxuICAgICAgICBuYW1lOiBzLm5hbWUsXG4gICAgICAgIHg6IE1hdGgucm91bmQocy54ICogMTApIC8gMTAsXG4gICAgICAgIHo6IE1hdGgucm91bmQocy56ICogMTApIC8gMTAsXG4gICAgICAgIHJhZGl1czogcy5yYWRpdXMsXG4gICAgICAgIHdpbmRBbmdsZTogTWF0aC5yb3VuZChzLndpbmRBbmdsZSAqIDEwMCkgLyAxMDAsXG4gICAgICAgIGludGVuc2l0eTogTWF0aC5yb3VuZChzLmludGVuc2l0eSAqIDEwMCkgLyAxMDAsXG4gICAgICB9KSksXG4gICAgfTtcbiAgfVxufVxuIiwgImltcG9ydCAqIGFzIFRIUkVFIGZyb20gJ3RocmVlJztcbmltcG9ydCB7IEdMVEZMb2FkZXIgfSBmcm9tICd0aHJlZS9hZGRvbnMvbG9hZGVycy9HTFRGTG9hZGVyLmpzJztcbmltcG9ydCB7XG4gIEFJX1BBTEVUVEUsXG4gIGdldE93bmVyQ29sb3JIZXgsXG4gIE1BWF9BSV9DQVBUQUlOUyxcbiAgTUFYX0VTQ09SVF9TSElQUyxcbiAgTUFYX1NUT1JNUyxcbiAgTU9OU1RFUl9IT01FUyxcbiAgU1RPUk1fREVGUyxcbiAgVEVBTV9DT0xPUlMsXG4gIFdPUkxEX0hBTEZfU0laRSxcbn0gZnJvbSAnLi9jb25zdGFudHMnO1xuaW1wb3J0IHR5cGUgeyBHYW1lU2ltdWxhdGlvbiB9IGZyb20gJy4vc2ltdWxhdGlvbic7XG5pbXBvcnQgdHlwZSB7IElzbGFuZEJpb21lLCBPd25lcklkLCBTaW1FdmVudCB9IGZyb20gJy4vdHlwZXMnO1xuXG5pbnRlcmZhY2UgRXNjb3J0VmlzdWFsIHtcbiAgcm9vdDogVEhSRUUuR3JvdXA7XG4gIGZsYWdNYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICByaW5nTWF0OiBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbDtcbiAgbGFzdE93bmVyOiBPd25lcklkO1xufVxuXG5pbnRlcmZhY2UgTW9uc3RlclZpc3VhbCB7XG4gIHJvb3Q6IFRIUkVFLkdyb3VwO1xuICBoZWFkOiBUSFJFRS5PYmplY3QzRCB8IG51bGw7XG4gIHRlbnRhY2xlczogQXJyYXk8eyBvYmo6IFRIUkVFLk9iamVjdDNEOyBiYXNlUng6IG51bWJlcjsgYmFzZVJ5OiBudW1iZXI7IGJhc2VSejogbnVtYmVyIH0+O1xuICB3YWtlTWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbn1cblxuaW50ZXJmYWNlIExvY2tSZXRpY2xlVmlzdWFsIHtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICByaW5nOiBUSFJFRS5Hcm91cDtcbiAgbGluZTogVEhSRUUuTGluZTtcbiAgbGluZVBvc2l0aW9uczogRmxvYXQzMkFycmF5O1xufVxuXG5pbnRlcmZhY2UgSXNsYW5kVmlzdWFsIHtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICBmbGFnTWF0OiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgZG9ja1JpbmdNYXQ6IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsO1xuICBjcmF0ZUdsb3c6IFRIUkVFLk1lc2g7XG4gIGxhc3RPd25lcjogT3duZXJJZDtcbn1cblxuaW50ZXJmYWNlIFRyZWFzdXJlSXNsYW5kVmlzdWFsIHtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICBzaG9yZUdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgbGlkUGl2b3Q6IFRIUkVFLkdyb3VwO1xuICBjaGVzdEdsb3dNYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICBkb2NrUmluZ01hdDogVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWw7XG4gIG1pc3RNYXQ6IFRIUkVFLlNoYWRlck1hdGVyaWFsO1xuICBiZWFtTWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbiAgZmxvYXRpbmdHZW06IFRIUkVFLk1lc2g7XG4gIGxpZE9wZW5BbXQ6IG51bWJlcjtcbn1cblxuaW50ZXJmYWNlIFBvb2xlZFBhcnRpY2xlIHtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgdng6IG51bWJlcjtcbiAgdnk6IG51bWJlcjtcbiAgdno6IG51bWJlcjtcbiAgbGlmZTogbnVtYmVyO1xuICBtYXhMaWZlOiBudW1iZXI7XG4gIGdyYXZpdHk6IG51bWJlcjtcbiAgc2NhbGUwOiBudW1iZXI7XG59XG5cbmludGVyZmFjZSBDYW5ub25iYWxsIHtcbiAgbWVzaDogVEhSRUUuTWVzaDtcbiAgeDogbnVtYmVyO1xuICB5OiBudW1iZXI7XG4gIHo6IG51bWJlcjtcbiAgdng6IG51bWJlcjtcbiAgdnk6IG51bWJlcjtcbiAgdno6IG51bWJlcjtcbiAgbGlmZTogbnVtYmVyO1xufVxuXG5pbnRlcmZhY2UgU2lua2luZ1NoaXBWaXN1YWwge1xuICByb290OiBUSFJFRS5Hcm91cDtcbiAgZmxhZ01hdDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gIGxhc3RPd25lcjogT3duZXJJZDtcbn1cblxuaW50ZXJmYWNlIFN0b3JtVmlzdWFsIHtcbiAgZ3JvdXA6IFRIUkVFLkdyb3VwO1xuICBjbG91ZEdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgdXBwZXJDbG91ZEdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgY2xvdWRCYXNlTWF0OiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgY2xvdWRUb3BNYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICByaW5nTWF0OiBUSFJFRS5TaGFkZXJNYXRlcmlhbDtcbiAgcmFpbkdyb3VwOiBUSFJFRS5Hcm91cDtcbiAgcmFpbk1hdDogVEhSRUUuU2hhZGVyTWF0ZXJpYWw7XG4gIGJvbHRHcm91cDogVEhSRUUuR3JvdXA7XG4gIGJvbHRNYXQ6IFRIUkVFLkxpbmVCYXNpY01hdGVyaWFsO1xuICB3aW5kQXJyb3c6IFRIUkVFLk1lc2g7XG59XG5cbmV4cG9ydCBjbGFzcyBHYW1lV29ybGQge1xuICBwdWJsaWMgc2NlbmU6IFRIUkVFLlNjZW5lO1xuICBwdWJsaWMgdGl0bGVDYW1lcmE6IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhO1xuICBwdWJsaWMgY2FtZXJhczogW1RIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhLCBUSFJFRS5QZXJzcGVjdGl2ZUNhbWVyYV07XG4gIHByaXZhdGUgb2NlYW5NYXQ6IFRIUkVFLlNoYWRlck1hdGVyaWFsO1xuICBwcml2YXRlIHNob3JlVGV4dHVyZTogVEhSRUUuRGF0YVRleHR1cmU7XG4gIHByaXZhdGUgc2hpcFJvb3RzOiBbVEhSRUUuR3JvdXAsIFRIUkVFLkdyb3VwXTtcbiAgcHJpdmF0ZSBlc2NvcnRWaXN1YWxzOiBFc2NvcnRWaXN1YWxbXSA9IFtdO1xuICBwcml2YXRlIHNpbmtpbmdTaGlwVmlzdWFsczogU2lua2luZ1NoaXBWaXN1YWxbXSA9IFtdO1xuICBwcml2YXRlIGxvY2tSZXRpY2xlczogTG9ja1JldGljbGVWaXN1YWxbXSA9IFtdO1xuICBwcml2YXRlIGFpU2hpcFJvb3RzOiBUSFJFRS5Hcm91cFtdID0gW107XG4gIHByaXZhdGUgbWVyY2hhbnRSb290czogVEhSRUUuR3JvdXBbXSA9IFtdO1xuICBwcml2YXRlIGlzbGFuZFZpc3VhbHM6IElzbGFuZFZpc3VhbFtdID0gW107XG4gIHByaXZhdGUgdHJlYXN1cmVWaXN1YWxzOiBUcmVhc3VyZUlzbGFuZFZpc3VhbFtdID0gW107XG4gIHByaXZhdGUgc3Rvcm1WaXN1YWxzOiBTdG9ybVZpc3VhbFtdID0gW107XG4gIHByaXZhdGUgbW9uc3RlclZpc3VhbHM6IE1vbnN0ZXJWaXN1YWxbXSA9IFtdO1xuICBwcml2YXRlIHBhcnRpY2xlczogUG9vbGVkUGFydGljbGVbXSA9IFtdO1xuICBwcml2YXRlIGNhbm5vbmJhbGxzOiBDYW5ub25iYWxsW10gPSBbXTtcbiAgcHJpdmF0ZSBzdW5MaWdodDogVEhSRUUuRGlyZWN0aW9uYWxMaWdodDtcbiAgcHJpdmF0ZSBjYWxtRm9nQ29sb3IgPSBuZXcgVEhSRUUuQ29sb3IoMHg3NmI4ZDgpO1xuICBwcml2YXRlIHN0b3JtRm9nQ29sb3IgPSBuZXcgVEhSRUUuQ29sb3IoMHgyMjM2NDgpO1xuICBwcml2YXRlIHRtcEZvZ0NvbG9yID0gbmV3IFRIUkVFLkNvbG9yKCk7XG4gIHByaXZhdGUgZWxhcHNlZCA9IDA7XG5cbiAgLy8gU2hhcmVkIHBhcnRpY2xlIGdlb21ldHJpZXMgJiBtYXRlcmlhbHNcbiAgcHJpdmF0ZSBzcGFya0dlbyA9IG5ldyBUSFJFRS5PY3RhaGVkcm9uR2VvbWV0cnkoMC40MiwgMCk7XG4gIHByaXZhdGUgc21va2VHZW8gPSBuZXcgVEhSRUUuRG9kZWNhaGVkcm9uR2VvbWV0cnkoMC42NSwgMCk7XG4gIHByaXZhdGUgYmFsbEdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgwLjMyLCA4LCA2KTtcbiAgcHJpdmF0ZSBnb2xkTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHhmZmQ1NGYsXG4gICAgZW1pc3NpdmU6IDB4ZmZhMDAwLFxuICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjQsXG4gICAgcm91Z2huZXNzOiAwLjI1LFxuICAgIG1ldGFsbmVzczogMC44NSxcbiAgfSk7XG4gIHByaXZhdGUgbXlzdGljTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHg3ZWY5ZmYsXG4gICAgZW1pc3NpdmU6IDB4MmVjNGQ2LFxuICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjM1LFxuICAgIHJvdWdobmVzczogMC4yLFxuICAgIG1ldGFsbmVzczogMC42NSxcbiAgfSk7XG4gIHByaXZhdGUgc21va2VNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGU4ZWNmMCxcbiAgICByb3VnaG5lc3M6IDAuOTUsXG4gICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgb3BhY2l0eTogMC43OCxcbiAgfSk7XG4gIHByaXZhdGUgc3BsYXNoTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICBjb2xvcjogMHhkZmY2ZmYsXG4gICAgZW1pc3NpdmU6IDB4NmRkNWZhLFxuICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjQsXG4gICAgcm91Z2huZXNzOiAwLjMsXG4gIH0pO1xuICBwcml2YXRlIHdvb2RNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoe1xuICAgIGNvbG9yOiAweGQ4OWI1MixcbiAgICBlbWlzc2l2ZTogMHg3YzRhMTIsXG4gICAgZW1pc3NpdmVJbnRlbnNpdHk6IDAuNSxcbiAgICByb3VnaG5lc3M6IDAuNyxcbiAgfSk7XG4gIHByaXZhdGUgYmFsbE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgY29sb3I6IDB4MjIyNDI4LFxuICAgIHJvdWdobmVzczogMC40LFxuICAgIG1ldGFsbmVzczogMC44LFxuICB9KTtcblxuICBjb25zdHJ1Y3RvcigpIHtcbiAgICB0aGlzLnNjZW5lID0gbmV3IFRIUkVFLlNjZW5lKCk7XG4gICAgdGhpcy5zY2VuZS5mb2cgPSBuZXcgVEhSRUUuRm9nRXhwMigweDc2YjhkOCwgMC4wMDEyNSk7XG5cbiAgICB0aGlzLnRpdGxlQ2FtZXJhID0gbmV3IFRIUkVFLlBlcnNwZWN0aXZlQ2FtZXJhKDQ2LCAxNiAvIDksIDEsIDE0MDApO1xuICAgIHRoaXMuY2FtZXJhcyA9IFtcbiAgICAgIG5ldyBUSFJFRS5QZXJzcGVjdGl2ZUNhbWVyYSg0OCwgOCAvIDksIDEsIDkwMCksXG4gICAgICBuZXcgVEhSRUUuUGVyc3BlY3RpdmVDYW1lcmEoNDgsIDggLyA5LCAxLCA5MDApLFxuICAgIF07XG5cbiAgICB0aGlzLnNoaXBSb290cyA9IFtuZXcgVEhSRUUuR3JvdXAoKSwgbmV3IFRIUkVFLkdyb3VwKCldO1xuICAgIHRoaXMuc2NlbmUuYWRkKHRoaXMuc2hpcFJvb3RzWzBdLCB0aGlzLnNoaXBSb290c1sxXSk7XG5cbiAgICAvLyBCYWxhbmNlZCAzLXBvaW50IHN1bmxpdCBuYXV0aWNhbCByaWdcbiAgICBjb25zdCBoZW1pID0gbmV3IFRIUkVFLkhlbWlzcGhlcmVMaWdodCgweGJiZTZmZiwgMHgxYTQ5NjYsIDEuMzUpO1xuICAgIHRoaXMuc2NlbmUuYWRkKGhlbWkpO1xuXG4gICAgdGhpcy5zdW5MaWdodCA9IG5ldyBUSFJFRS5EaXJlY3Rpb25hbExpZ2h0KDB4ZmZmMWQwLCAyLjU1KTtcbiAgICB0aGlzLnN1bkxpZ2h0LnBvc2l0aW9uLnNldCgxNDAsIDIyMCwgMTIwKTtcbiAgICB0aGlzLnN1bkxpZ2h0LmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93Lm1hcFNpemUuc2V0KDIwNDgsIDIwNDgpO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5uZWFyID0gMjA7XG4gICAgdGhpcy5zdW5MaWdodC5zaGFkb3cuY2FtZXJhLmZhciA9IDc2MDtcbiAgICBjb25zdCBkID0gMzUwO1xuICAgIHRoaXMuc3VuTGlnaHQuc2hhZG93LmNhbWVyYS5sZWZ0ID0gLWQ7XG4gICAgdGhpcy5zdW5MaWdodC5zaGFkb3cuY2FtZXJhLnJpZ2h0ID0gZDtcbiAgICB0aGlzLnN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEudG9wID0gZDtcbiAgICB0aGlzLnN1bkxpZ2h0LnNoYWRvdy5jYW1lcmEuYm90dG9tID0gLWQ7XG4gICAgdGhpcy5zdW5MaWdodC5zaGFkb3cuYmlhcyA9IC0wLjAwMDU7XG4gICAgdGhpcy5zY2VuZS5hZGQodGhpcy5zdW5MaWdodCk7XG5cbiAgICBjb25zdCByaW0gPSBuZXcgVEhSRUUuRGlyZWN0aW9uYWxMaWdodCgweDZlYzZmZiwgMC42NSk7XG4gICAgcmltLnBvc2l0aW9uLnNldCgtMTgwLCA5NSwgLTE1MCk7XG4gICAgdGhpcy5zY2VuZS5hZGQocmltKTtcblxuICAgIC8vIEF0bW9zcGhlcmljIGdyYWRpZW50IHNreSBkb21lIChyYWRpdXMgMTIwMCBmaXRzIGNsZWFubHkgaW5zaWRlIHRpdGxlQ2FtZXJhIGZhcj0xNDAwKVxuICAgIGNvbnN0IHNreUdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgxMjAwLCAyNCwgMTYpO1xuICAgIGNvbnN0IHNreU1hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICBzaWRlOiBUSFJFRS5CYWNrU2lkZSxcbiAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgdVplbml0aDogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMWQ2Y2E4JykgfSxcbiAgICAgICAgdUhvcml6b246IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzllZDhlZScpIH0sXG4gICAgICAgIHVHcm91bmQ6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignIzBjM2I1ZScpIH0sXG4gICAgICB9LFxuICAgICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICAgIHZhcnlpbmcgdmVjMyB2V29ybGREaXI7XG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICB2ZWM0IHdwID0gbW9kZWxNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICAgIHZXb3JsZERpciA9IG5vcm1hbGl6ZShtYXQzKG1vZGVsTWF0cml4KSAqIHBvc2l0aW9uKTtcbiAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiB2aWV3TWF0cml4ICogd3A7XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICB1bmlmb3JtIHZlYzMgdVplbml0aDtcbiAgICAgICAgdW5pZm9ybSB2ZWMzIHVIb3Jpem9uO1xuICAgICAgICB1bmlmb3JtIHZlYzMgdUdyb3VuZDtcbiAgICAgICAgdmFyeWluZyB2ZWMzIHZXb3JsZERpcjtcbiAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgIGZsb2F0IGggPSBjbGFtcCh2V29ybGREaXIueSwgLTEuMCwgMS4wKTtcbiAgICAgICAgICB2ZWMzIGNvbCA9IGggPj0gMC4wXG4gICAgICAgICAgICA/IG1peCh1SG9yaXpvbiwgdVplbml0aCwgcG93KG1heChoLCAxZS00KSwgMC41NSkpXG4gICAgICAgICAgICA6IG1peCh1SG9yaXpvbiwgdUdyb3VuZCwgcG93KG1heCgtaCwgMWUtNCksIDAuNDUpKTtcbiAgICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KGNvbCwgMS4wKTtcbiAgICAgICAgICAjaW5jbHVkZSA8dG9uZW1hcHBpbmdfZnJhZ21lbnQ+XG4gICAgICAgICAgI2luY2x1ZGUgPGNvbG9yc3BhY2VfZnJhZ21lbnQ+XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgfSk7XG4gICAgdGhpcy5zY2VuZS5hZGQobmV3IFRIUkVFLk1lc2goc2t5R2VvLCBza3lNYXQpKTtcblxuICAgIC8vIFByZS1hbGxvY2F0ZSBiYXRoeW1ldHJ5ICYgc2hvcmVsaW5lIGRpc3RhbmNlIERhdGFUZXh0dXJlIChiYWtlZCBpbiBsb2FkQXNzZXRzKVxuICAgIGNvbnN0IHNob3JlU2l6ZSA9IDI1NjtcbiAgICBjb25zdCBzaG9yZURhdGEgPSBuZXcgVWludDhBcnJheShzaG9yZVNpemUgKiBzaG9yZVNpemUgKiA0KTtcbiAgICB0aGlzLnNob3JlVGV4dHVyZSA9IG5ldyBUSFJFRS5EYXRhVGV4dHVyZShzaG9yZURhdGEsIHNob3JlU2l6ZSwgc2hvcmVTaXplLCBUSFJFRS5SR0JBRm9ybWF0KTtcbiAgICB0aGlzLnNob3JlVGV4dHVyZS5tYWdGaWx0ZXIgPSBUSFJFRS5MaW5lYXJGaWx0ZXI7XG4gICAgdGhpcy5zaG9yZVRleHR1cmUubWluRmlsdGVyID0gVEhSRUUuTGluZWFyRmlsdGVyO1xuICAgIHRoaXMuc2hvcmVUZXh0dXJlLndyYXBTID0gVEhSRUUuQ2xhbXBUb0VkZ2VXcmFwcGluZztcbiAgICB0aGlzLnNob3JlVGV4dHVyZS53cmFwVCA9IFRIUkVFLkNsYW1wVG9FZGdlV3JhcHBpbmc7XG4gICAgdGhpcy5zaG9yZVRleHR1cmUubmVlZHNVcGRhdGUgPSB0cnVlO1xuXG4gICAgLy8gRWxldmF0ZWQgU3R5bGl6ZWQgM0QgT2NlYW4gU2hhZGVyIChsYXllcmVkIGRpcmVjdGlvbmFsIHdhdmVzLCBub3JtYWwgbGlnaHRpbmcsIGNhdXN0aWNzLCBzdW4gZ2xpbnRzLCBGcmVzbmVsLCBiYXRoeW1ldHJ5ICYgc2hvcmVsaW5lIHN1cmYpXG4gICAgY29uc3Qgb2NlYW5HZW8gPSBuZXcgVEhSRUUuUGxhbmVHZW9tZXRyeSgyNDAwLCAyNDAwLCAyMjAsIDIyMCk7XG4gICAgb2NlYW5HZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIHRoaXMub2NlYW5NYXQgPSBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgdVRpbWU6IHsgdmFsdWU6IDAgfSxcbiAgICAgICAgdVdvcmxkSGFsZjogeyB2YWx1ZTogV09STERfSEFMRl9TSVpFIH0sXG4gICAgICAgIHVTaG9yZUV4dGVudDogeyB2YWx1ZTogV09STERfSEFMRl9TSVpFICsgNDQgfSxcbiAgICAgICAgdVNob3JlTWFwOiB7IHZhbHVlOiB0aGlzLnNob3JlVGV4dHVyZSB9LFxuICAgICAgICB1QWJ5c3NDb2xvcjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMDUyYTRhJykgfSxcbiAgICAgICAgdURlZXBDb2xvcjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMDg0Yjc4JykgfSxcbiAgICAgICAgdU1pZENvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyMwZTc4YTYnKSB9LFxuICAgICAgICB1U2hhbGxvd0NvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyMyNWMyYzknKSB9LFxuICAgICAgICB1U3Rvcm1Db2xvcjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjMDgxYTI5JykgfSxcbiAgICAgICAgdVNreVJlZmxlY3RDb2xvcjogeyB2YWx1ZTogbmV3IFRIUkVFLkNvbG9yKCcjOWNlMGY3JykgfSxcbiAgICAgICAgdVN1bkNvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyNmZmY1ZDYnKSB9LFxuICAgICAgICB1Rm9hbUNvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyNlY2ZiZmYnKSB9LFxuICAgICAgICB1U3VuRGlyOiB7IHZhbHVlOiBuZXcgVEhSRUUuVmVjdG9yMygxNDAsIDIyMCwgMTIwKS5ub3JtYWxpemUoKSB9LFxuICAgICAgICB1Rm9nQ29sb3I6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcigweDc2YjhkOCkgfSxcbiAgICAgICAgdUZvZ0RlbnNpdHk6IHsgdmFsdWU6IDAuMDAxMjUgfSxcbiAgICAgICAgdVN3ZWxsSW50ZW5zaXR5OiB7IHZhbHVlOiAwIH0sXG4gICAgICAgIHVTd2VsbERpcjogeyB2YWx1ZTogbmV3IFRIUkVFLlZlY3RvcjIoMC44MSwgMC41OCkgfSxcbiAgICAgICAgdVN0b3Jtczoge1xuICAgICAgICAgIHZhbHVlOiBbXG4gICAgICAgICAgICBuZXcgVEhSRUUuVmVjdG9yNCgwLCAwLCAxLCAwKSxcbiAgICAgICAgICAgIG5ldyBUSFJFRS5WZWN0b3I0KDAsIDAsIDEsIDApLFxuICAgICAgICAgICAgbmV3IFRIUkVFLlZlY3RvcjQoMCwgMCwgMSwgMCksXG4gICAgICAgICAgICBuZXcgVEhSRUUuVmVjdG9yNCgwLCAwLCAxLCAwKSxcbiAgICAgICAgICAgIG5ldyBUSFJFRS5WZWN0b3I0KDAsIDAsIDEsIDApLFxuICAgICAgICAgICAgbmV3IFRIUkVFLlZlY3RvcjQoMCwgMCwgMSwgMCksXG4gICAgICAgICAgXSxcbiAgICAgICAgfSxcbiAgICAgIH0sXG4gICAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgICAgdW5pZm9ybSBmbG9hdCB1VGltZTtcbiAgICAgICAgdW5pZm9ybSBmbG9hdCB1U3dlbGxJbnRlbnNpdHk7XG4gICAgICAgIHVuaWZvcm0gdmVjMiB1U3dlbGxEaXI7XG4gICAgICAgIHVuaWZvcm0gdmVjNCB1U3Rvcm1zWzZdO1xuICAgICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkUG9zO1xuICAgICAgICB2YXJ5aW5nIHZlYzMgdk5vcm1hbFc7XG4gICAgICAgIHZhcnlpbmcgZmxvYXQgdldhdmU7XG4gICAgICAgIHZhcnlpbmcgZmxvYXQgdlN0b3JtRmFjdG9yO1xuXG4gICAgICAgIHZvaWQgYWRkV2F2ZSh2ZWMyIHAsIHZlYzIgZGlyLCBmbG9hdCBmcmVxLCBmbG9hdCBzcGVlZCwgZmxvYXQgYW1wLCBpbm91dCBmbG9hdCBoLCBpbm91dCB2ZWMyIGdyYWQpIHtcbiAgICAgICAgICBmbG9hdCBwaGFzZSA9IGRvdChwLCBkaXIpICogZnJlcSArIHVUaW1lICogc3BlZWQ7XG4gICAgICAgICAgZmxvYXQgcyA9IHNpbihwaGFzZSk7XG4gICAgICAgICAgZmxvYXQgYyA9IGNvcyhwaGFzZSk7XG4gICAgICAgICAgLy8gU2hhcnBlciBjcmVzdHMgdmlhIHRyb2Nob2lkLWxpa2Ugc2hhcGluZ1xuICAgICAgICAgIGggKz0gKHMgKyAwLjIwICogc2luKHBoYXNlICogMi4wKSkgKiBhbXA7XG4gICAgICAgICAgZmxvYXQgZFBoYXNlID0gKGMgKyAwLjQwICogY29zKHBoYXNlICogMi4wKSkgKiBhbXAgKiBmcmVxO1xuICAgICAgICAgIGdyYWQgKz0gZGlyICogZFBoYXNlO1xuICAgICAgICB9XG5cbiAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgIHZlYzMgcG9zID0gcG9zaXRpb247XG4gICAgICAgICAgZmxvYXQgc3Rvcm1GID0gMC4wO1xuICAgICAgICAgIGZvciAoaW50IGkgPSAwOyBpIDwgNjsgaSsrKSB7XG4gICAgICAgICAgICBmbG9hdCBkID0gbGVuZ3RoKHBvcy54eiAtIHVTdG9ybXNbaV0ueHkpO1xuICAgICAgICAgICAgZmxvYXQgZiA9ICgxLjAgLSBzbW9vdGhzdGVwKHVTdG9ybXNbaV0ueiAqIDAuMjIsIHVTdG9ybXNbaV0ueiAqIDEuMTgsIGQpKSAqIHVTdG9ybXNbaV0udztcbiAgICAgICAgICAgIHN0b3JtRiA9IG1heChzdG9ybUYsIGYpO1xuICAgICAgICAgIH1cblxuICAgICAgICAgIGZsb2F0IHJvdWdoID0gMS4wICsgc3Rvcm1GICogMy4wNSArIHVTd2VsbEludGVuc2l0eSAqIDEuMTU7XG4gICAgICAgICAgZmxvYXQgaCA9IDAuMDtcbiAgICAgICAgICB2ZWMyIGdyYWQgPSB2ZWMyKDAuMCk7XG5cbiAgICAgICAgICAvLyA0IG5vbi1vcnRob2dvbmFsIHdhdmUgb2N0YXZlcyBmb3Igb3JnYW5pYywgbm9uLWdyaWQgb2NlYW4gcm9sbGVyc1xuICAgICAgICAgIGFkZFdhdmUocG9zLnh6LCBub3JtYWxpemUodmVjMiggMC44NiwgIDAuNTEpKSwgMC4wNzIsIDEuNDAsIDAuMzggKiByb3VnaCwgaCwgZ3JhZCk7XG4gICAgICAgICAgYWRkV2F2ZShwb3MueHosIG5vcm1hbGl6ZSh2ZWMyKC0wLjQyLCAgMC45MSkpLCAwLjExMiwgMS45MCwgMC4yNSAqIHJvdWdoLCBoLCBncmFkKTtcbiAgICAgICAgICBhZGRXYXZlKHBvcy54eiwgbm9ybWFsaXplKHZlYzIoIDAuOTQsIC0wLjM0KSksIDAuMTY1LCAyLjI1LCAwLjE2ICogcm91Z2gsIGgsIGdyYWQpO1xuICAgICAgICAgIGFkZFdhdmUocG9zLnh6LCBub3JtYWxpemUodmVjMigtMC43OCwgLTAuNjIpKSwgMC4yMzAsIDIuNzUsIDAuMTAgKiByb3VnaCwgaCwgZ3JhZCk7XG5cbiAgICAgICAgICAvLyBFeHRyYSBzdGVlcCBjaG9wcHkgY3Jvc3Mtd2F2ZXMgaW5zaWRlIHN0b3JtIHpvbmVzXG4gICAgICAgICAgaWYgKHN0b3JtRiA+IDAuMDEpIHtcbiAgICAgICAgICAgIGFkZFdhdmUocG9zLnh6LCBub3JtYWxpemUodmVjMiggMC4zNCwgLTAuOTQpKSwgMC4yODUsIDMuNjAsIDAuNDIgKiBzdG9ybUYsIGgsIGdyYWQpO1xuICAgICAgICAgICAgYWRkV2F2ZShwb3MueHosIG5vcm1hbGl6ZSh2ZWMyKC0wLjkyLCAgMC4zOSkpLCAwLjM1MCwgNC4xMCwgMC4yOCAqIHN0b3JtRiwgaCwgZ3JhZCk7XG4gICAgICAgICAgfVxuXG4gICAgICAgICAgLy8gRGlyZWN0aW9uYWwgb2NlYW4gc3dlbGwgKyBzdG9ybSBzdXJnZVxuICAgICAgICAgIGZsb2F0IHN3ZWxsQW1wID0gKDAuNTAgKiB1U3dlbGxJbnRlbnNpdHkgKyAwLjgyICogc3Rvcm1GKTtcbiAgICAgICAgICBpZiAoc3dlbGxBbXAgPiAwLjAwMSkge1xuICAgICAgICAgICAgYWRkV2F2ZShwb3MueHosIG5vcm1hbGl6ZSh1U3dlbGxEaXIpLCAwLjA1OCwgMS45NSwgc3dlbGxBbXAsIGgsIGdyYWQpO1xuICAgICAgICAgIH1cblxuICAgICAgICAgIHBvcy55ICs9IGg7XG4gICAgICAgICAgdldhdmUgPSBoO1xuICAgICAgICAgIHZTdG9ybUZhY3RvciA9IHN0b3JtRjtcbiAgICAgICAgICB2Tm9ybWFsVyA9IG5vcm1hbGl6ZSh2ZWMzKC1ncmFkLnggKiAxLjUsIDEuMCwgLWdyYWQueSAqIDEuNSkpO1xuICAgICAgICAgIHZlYzQgd3AgPSBtb2RlbE1hdHJpeCAqIHZlYzQocG9zLCAxLjApO1xuICAgICAgICAgIHZXb3JsZFBvcyA9IHdwLnh5ejtcbiAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiB2aWV3TWF0cml4ICogd3A7XG4gICAgICAgIH1cbiAgICAgIGAsXG4gICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICB1bmlmb3JtIGZsb2F0IHVUaW1lO1xuICAgICAgICB1bmlmb3JtIGZsb2F0IHVXb3JsZEhhbGY7XG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdVNob3JlRXh0ZW50O1xuICAgICAgICB1bmlmb3JtIHNhbXBsZXIyRCB1U2hvcmVNYXA7XG4gICAgICAgIHVuaWZvcm0gdmVjMyB1QWJ5c3NDb2xvcjtcbiAgICAgICAgdW5pZm9ybSB2ZWMzIHVEZWVwQ29sb3I7XG4gICAgICAgIHVuaWZvcm0gdmVjMyB1TWlkQ29sb3I7XG4gICAgICAgIHVuaWZvcm0gdmVjMyB1U2hhbGxvd0NvbG9yO1xuICAgICAgICB1bmlmb3JtIHZlYzMgdVN0b3JtQ29sb3I7XG4gICAgICAgIHVuaWZvcm0gdmVjMyB1U2t5UmVmbGVjdENvbG9yO1xuICAgICAgICB1bmlmb3JtIHZlYzMgdVN1bkNvbG9yO1xuICAgICAgICB1bmlmb3JtIHZlYzMgdUZvYW1Db2xvcjtcbiAgICAgICAgdW5pZm9ybSB2ZWMzIHVTdW5EaXI7XG4gICAgICAgIHVuaWZvcm0gdmVjMyB1Rm9nQ29sb3I7XG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdUZvZ0RlbnNpdHk7XG4gICAgICAgIHVuaWZvcm0gZmxvYXQgdVN3ZWxsSW50ZW5zaXR5O1xuICAgICAgICB1bmlmb3JtIHZlYzIgdVN3ZWxsRGlyO1xuICAgICAgICB2YXJ5aW5nIHZlYzMgdldvcmxkUG9zO1xuICAgICAgICB2YXJ5aW5nIHZlYzMgdk5vcm1hbFc7XG4gICAgICAgIHZhcnlpbmcgZmxvYXQgdldhdmU7XG4gICAgICAgIHZhcnlpbmcgZmxvYXQgdlN0b3JtRmFjdG9yO1xuXG4gICAgICAgIGZsb2F0IGhhc2gyMSh2ZWMyIHApIHtcbiAgICAgICAgICBwID0gZnJhY3QocCAqIHZlYzIoMTIzLjM0LCA0NTYuMjEpKTtcbiAgICAgICAgICBwICs9IGRvdChwLCBwICsgNDUuMzIpO1xuICAgICAgICAgIHJldHVybiBmcmFjdChwLnggKiBwLnkpO1xuICAgICAgICB9XG5cbiAgICAgICAgZmxvYXQgdm5vaXNlKHZlYzIgcCkge1xuICAgICAgICAgIHZlYzIgaSA9IGZsb29yKHApO1xuICAgICAgICAgIHZlYzIgZiA9IGZyYWN0KHApO1xuICAgICAgICAgIHZlYzIgdSA9IGYgKiBmICogKDMuMCAtIDIuMCAqIGYpO1xuICAgICAgICAgIGZsb2F0IGEgPSBoYXNoMjEoaSk7XG4gICAgICAgICAgZmxvYXQgYiA9IGhhc2gyMShpICsgdmVjMigxLjAsIDAuMCkpO1xuICAgICAgICAgIGZsb2F0IGMgPSBoYXNoMjEoaSArIHZlYzIoMC4wLCAxLjApKTtcbiAgICAgICAgICBmbG9hdCBkID0gaGFzaDIxKGkgKyB2ZWMyKDEuMCwgMS4wKSk7XG4gICAgICAgICAgcmV0dXJuIG1peChtaXgoYSwgYiwgdS54KSwgbWl4KGMsIGQsIHUueCksIHUueSk7XG4gICAgICAgIH1cblxuICAgICAgICBmbG9hdCBmYm0odmVjMiBwKSB7XG4gICAgICAgICAgZmxvYXQgdiA9IDAuMDtcbiAgICAgICAgICBmbG9hdCBhID0gMC41O1xuICAgICAgICAgIG1hdDIgcm90ID0gbWF0MigwLjgwLCAwLjYwLCAtMC42MCwgMC44MCk7XG4gICAgICAgICAgZm9yIChpbnQgaSA9IDA7IGkgPCAzOyBpKyspIHtcbiAgICAgICAgICAgIHYgKz0gYSAqIHZub2lzZShwKTtcbiAgICAgICAgICAgIHAgPSByb3QgKiBwICogMi4wNiArIHZlYzIoMTEuMywgNy4xKTtcbiAgICAgICAgICAgIGEgKj0gMC41O1xuICAgICAgICAgIH1cbiAgICAgICAgICByZXR1cm4gdjtcbiAgICAgICAgfVxuXG4gICAgICAgIC8vIFNoYXJwIG9yZ2FuaWMgY2F1c3RpYyB3ZWIgZnJvbSBkdWFsLWxheWVyIHJpZGdlZCBub2lzZVxuICAgICAgICBmbG9hdCBjYXVzdGljUGF0dGVybih2ZWMyIHAsIGZsb2F0IHQpIHtcbiAgICAgICAgICBmbG9hdCBhID0gYWJzKHZub2lzZShwICogMC4yNCArIHZlYzIodCAqIDAuMzUsIC10ICogMC4yNCkpICogMi4wIC0gMS4wKTtcbiAgICAgICAgICBmbG9hdCBiID0gYWJzKHZub2lzZShwICogMC4yOSArIHZlYzIoLXQgKiAwLjI4LCB0ICogMC4zOCkgKyB2ZWMyKGEgKiAxLjQsIC1hICogMS4xKSkgKiAyLjAgLSAxLjApO1xuICAgICAgICAgIGZsb2F0IHJpZGdlID0gMS4wIC0gbWluKGEsIGIpO1xuICAgICAgICAgIHJldHVybiBwb3coY2xhbXAocmlkZ2UsIDAuMCwgMS4wKSwgNC4wKTtcbiAgICAgICAgfVxuXG4gICAgICAgIHZvaWQgbWFpbigpIHtcbiAgICAgICAgICB2ZWMyIHAgPSB2V29ybGRQb3MueHo7XG4gICAgICAgICAgdmVjMyBWID0gbm9ybWFsaXplKGNhbWVyYVBvc2l0aW9uIC0gdldvcmxkUG9zKTtcbiAgICAgICAgICB2ZWMzIEwgPSBub3JtYWxpemUodVN1bkRpcik7XG5cbiAgICAgICAgICAvLyBTYW1wbGUgYmFrZWQgaXNsYW5kIHNob3JlbGluZSAmIGJhdGh5bWV0cnkgbWFwXG4gICAgICAgICAgdmVjMiBzaG9yZVV2ID0gKHAgLyAodVNob3JlRXh0ZW50ICogMi4wKSkgKyAwLjU7XG4gICAgICAgICAgdmVjMyBzaG9yZURhdGEgPSAoc2hvcmVVdi54ID4gMC4wICYmIHNob3JlVXYueCA8IDEuMCAmJiBzaG9yZVV2LnkgPiAwLjAgJiYgc2hvcmVVdi55IDwgMS4wKVxuICAgICAgICAgICAgPyB0ZXh0dXJlMkQodVNob3JlTWFwLCBzaG9yZVV2KS5yZ2JcbiAgICAgICAgICAgIDogdmVjMygwLjAsIDAuMCwgMC41KTtcbiAgICAgICAgICBmbG9hdCBzaGFsbG93TWFzayA9IHNob3JlRGF0YS5yO1xuICAgICAgICAgIGZsb2F0IHN1cmZNYXNrID0gc2hvcmVEYXRhLmc7XG4gICAgICAgICAgZmxvYXQgYmF0aHkgPSBzaG9yZURhdGEuYjtcblxuICAgICAgICAgIC8vIE11bHRpLXNjYWxlIG9yZ2FuaWMgZG9tYWluLXdhcnBlZCByaXBwbGVzICh6ZXJvIGdyaWQgYXJ0aWZhY3RzKVxuICAgICAgICAgIGZsb2F0IHQgPSB1VGltZTtcbiAgICAgICAgICB2ZWMyIGRyaWZ0QSA9IHZlYzIodCAqIDAuNDUsIHQgKiAwLjMwKTtcbiAgICAgICAgICB2ZWMyIGRyaWZ0QiA9IHZlYzIoLXQgKiAwLjM0LCB0ICogMC41MCk7XG4gICAgICAgICAgZmxvYXQgbkEgPSBmYm0ocCAqIDAuMDg1ICsgZHJpZnRBKTtcbiAgICAgICAgICBmbG9hdCBuQiA9IGZibShwICogMC4xNjUgKyBkcmlmdEIgKyB2ZWMyKG5BICogMS41LCAtbkEgKiAxLjIpKTtcbiAgICAgICAgICBmbG9hdCBuRmluZSA9IHZub2lzZShwICogMC40NiArIHZlYzIobkIgKiAxLjggLSB0ICogMC43NSwgdCAqIDAuNikpO1xuXG4gICAgICAgICAgLy8gU3Ryb25nIHJpcHBsZSBub3JtYWwgcGVydHVyYmF0aW9uIGZvciBjcmlzcCBzdHlsaXplZCAzRCB3YXZlIGZhY2V0c1xuICAgICAgICAgIGZsb2F0IGVwcyA9IDAuNDI7XG4gICAgICAgICAgZmxvYXQgbnggPSBmYm0oKHAgKyB2ZWMyKGVwcywgMC4wKSkgKiAwLjE2ICsgZHJpZnRCKSAtIGZibSgocCAtIHZlYzIoZXBzLCAwLjApKSAqIDAuMTYgKyBkcmlmdEIpO1xuICAgICAgICAgIGZsb2F0IG56ID0gZmJtKChwICsgdmVjMigwLjAsIGVwcykpICogMC4xNiArIGRyaWZ0QikgLSBmYm0oKHAgLSB2ZWMyKDAuMCwgZXBzKSkgKiAwLjE2ICsgZHJpZnRCKTtcbiAgICAgICAgICBmbG9hdCBkZXRhaWxTdHIgPSAxLjE1ICsgdlN0b3JtRmFjdG9yICogMC42NTtcbiAgICAgICAgICB2ZWMzIE4gPSBub3JtYWxpemUodk5vcm1hbFcgKyB2ZWMzKC1ueCAqIGRldGFpbFN0ciwgMC4wLCAtbnogKiBkZXRhaWxTdHIpKTtcblxuICAgICAgICAgIC8vIFJpY2ggZGVwdGggJiBiYXRoeW1ldHJ5IGNvbG9yIHZhcmlhdGlvblxuICAgICAgICAgIGZsb2F0IHJhZGlhbERlcHRoID0gY2xhbXAobGVuZ3RoKHApIC8gKHVXb3JsZEhhbGYgKiAxLjMyKSwgMC4wLCAxLjApO1xuICAgICAgICAgIHZlYzMgb2NlYW5Db2wgPSBtaXgodU1pZENvbG9yLCB1RGVlcENvbG9yLCBjbGFtcChyYWRpYWxEZXB0aCAqIDAuOCArICgxLjAgLSBiYXRoeSkgKiAwLjMyLCAwLjAsIDEuMCkpO1xuICAgICAgICAgIG9jZWFuQ29sID0gbWl4KG9jZWFuQ29sLCB1QWJ5c3NDb2xvciwgc21vb3Roc3RlcCgwLjU1LCAxLjE1LCByYWRpYWxEZXB0aCkpO1xuICAgICAgICAgIC8vIEx1bWlub3VzIHR1cnF1b2lzZS1lbWVyYWxkIGNvYXN0YWwgc2hhbGxvd3MgYXJvdW5kIGV2ZXJ5IGlzbGFuZFxuICAgICAgICAgIG9jZWFuQ29sID0gbWl4KG9jZWFuQ29sLCB1U2hhbGxvd0NvbG9yLCBzbW9vdGhzdGVwKDAuMDUsIDAuODIsIHNoYWxsb3dNYXNrKSAqIDAuOTApO1xuICAgICAgICAgIC8vIERhcmsgYnJvb2Rpbmcgc2xhdGUtbmF2eSBpbnNpZGUgc3Rvcm1zXG4gICAgICAgICAgb2NlYW5Db2wgPSBtaXgob2NlYW5Db2wsIHVTdG9ybUNvbG9yLCBjbGFtcCh2U3Rvcm1GYWN0b3IgKiAwLjgwLCAwLjAsIDAuODApKTtcblxuICAgICAgICAgIC8vIFNjdWxwdGVkIHdhdmUgdHJvdWdoLXRvLWNyZXN0IGxpZ2h0aW5nICYgdHVycXVvaXNlIHN1YnN1cmZhY2Ugc2NhdHRlcmluZ1xuICAgICAgICAgIGZsb2F0IG5kb3RsID0gbWF4KGRvdChOLCBMKSwgMC4wKTtcbiAgICAgICAgICBmbG9hdCBjcmVzdEhlaWdodCA9IHNtb290aHN0ZXAoLTAuNDUsIDAuODUsIHZXYXZlICsgKG5CIC0gMC41KSAqIDAuNDUpO1xuICAgICAgICAgIHZlYzMgdHJvdWdoVGludCA9IG9jZWFuQ29sICogMC42MjtcbiAgICAgICAgICB2ZWMzIGNyZXN0VGludCA9IG9jZWFuQ29sICogMS4xOCArIHZlYzMoMC4wNCwgMC4yNCwgMC4yOCkgKiAoMS4wIC0gdlN0b3JtRmFjdG9yICogMC43NSk7XG4gICAgICAgICAgdmVjMyBjb2wgPSBtaXgodHJvdWdoVGludCwgY3Jlc3RUaW50LCBjbGFtcChjcmVzdEhlaWdodCAqIDAuNzIgKyBuZG90bCAqIDAuNDIsIDAuMCwgMS4wKSk7XG5cbiAgICAgICAgICAvLyBVbmRlcndhdGVyIHN1bmxpdCBjYXVzdGljIHdlYiAoc3Ryb25nZXN0IGluIHNoYWxsb3dzLCBzdWJ0bGUgaW4gb3BlbiBzZWEsIGhpZGRlbiBpbiBzdG9ybXMpXG4gICAgICAgICAgZmxvYXQgY2F1c3QgPSBjYXVzdGljUGF0dGVybihwICsgdmVjMihuQSAqIDIuMiwgbkIgKiAyLjIpLCB0KTtcbiAgICAgICAgICBjb2wgKz0gdmVjMygwLjE0LCAwLjQ0LCAwLjUwKSAqIGNhdXN0ICogKDAuMjQgKyBzaGFsbG93TWFzayAqIDAuNTUpICogKDEuMCAtIHZTdG9ybUZhY3RvciAqIDAuODUpO1xuXG4gICAgICAgICAgLy8gRnJlc25lbCBza3kgcmVmbGVjdGlvbiAoZ3JhemluZyBhbmdsZXMgcmVmbGVjdCBicmlnaHQgc2t5LCBkYXJrZW5lZCBpbiBzdG9ybXMpXG4gICAgICAgICAgZmxvYXQgZnJlc25lbCA9IHBvdyhjbGFtcCgxLjAgLSBtYXgoZG90KE4sIFYpLCAwLjApLCAwLjAsIDEuMCksIDMuMCk7XG4gICAgICAgICAgdmVjMyBza3lSZWYgPSBtaXgodVNreVJlZmxlY3RDb2xvciwgdmVjMygwLjI0LCAwLjM2LCAwLjQ2KSwgdlN0b3JtRmFjdG9yICogMC44NSk7XG4gICAgICAgICAgY29sID0gbWl4KGNvbCwgc2t5UmVmLCBmcmVzbmVsICogMC41Nik7XG5cbiAgICAgICAgICAvLyBDcmlzcCBzdW5saXQgc3BlY3VsYXIgZ2xpbnRzIGRhbmNpbmcgb24gcmlwcGxlcyAmIHdhdmUgY3Jlc3RzXG4gICAgICAgICAgdmVjMyBIID0gbm9ybWFsaXplKEwgKyBWKTtcbiAgICAgICAgICBmbG9hdCBzcGVjQnJvYWQgPSBwb3cobWF4KGRvdChOLCBIKSwgMC4wKSwgMjIuMCkgKiAwLjI2O1xuICAgICAgICAgIGZsb2F0IHNwZWNTcGFya2xlID0gcG93KG1heChkb3QoTiwgSCksIDAuMCksIDg1LjApICogKDAuNTUgKyBuRmluZSAqIDAuODUpO1xuICAgICAgICAgIGZsb2F0IHN1blZpcyA9IDEuMCAtIHZTdG9ybUZhY3RvciAqIDAuODI7XG4gICAgICAgICAgY29sICs9IHVTdW5Db2xvciAqIChzcGVjQnJvYWQgKyBzcGVjU3BhcmtsZSkgKiBzdW5WaXM7XG5cbiAgICAgICAgICAvLyBPcmdhbmljIHdoaXRlY2FwIHNlYSBmb2FtIG9uIHN0ZWVwIGNyZXN0cyAmIHdpbmQtc3dlcHQgd2F2ZXNcbiAgICAgICAgICBmbG9hdCBmb2FtTm9pc2UgPSBmYm0ocCAqIDAuMjQgKyB2ZWMyKG5BICogMi4wIC0gdCAqIDAuNjAsIG5CICogMS44ICsgdCAqIDAuNDgpKTtcbiAgICAgICAgICBmbG9hdCBjcmVzdE1hc2sgPSBzbW9vdGhzdGVwKDAuMjQgLSB2U3Rvcm1GYWN0b3IgKiAwLjIyLCAwLjkyLCB2V2F2ZSArIChuQiAtIDAuNDYpICogMC42Mik7XG4gICAgICAgICAgZmxvYXQgd2hpdGVjYXAgPSBzbW9vdGhzdGVwKDAuNDggLSB2U3Rvcm1GYWN0b3IgKiAwLjE0LCAwLjcyLCBmb2FtTm9pc2UpICogKGNyZXN0TWFzayAqICgwLjYyICsgdlN0b3JtRmFjdG9yICogMC41MiArIHVTd2VsbEludGVuc2l0eSAqIDAuMjgpKTtcblxuICAgICAgICAgIC8vIENyaXNwIGZpbmUgZm9hbSBsYWNlIGluIGFjdGl2ZSB3YXZlIGJhbmRzXG4gICAgICAgICAgZmxvYXQgd2lzcCA9IHNtb290aHN0ZXAoMC42OCAtIHZTdG9ybUZhY3RvciAqIDAuMTAsIDAuODMsIGZvYW1Ob2lzZSAqIDAuNjIgKyBuRmluZSAqIDAuMzgpICogKDAuMjYgKyB2U3Rvcm1GYWN0b3IgKiAwLjMwKTtcblxuICAgICAgICAgIC8vIEFuaW1hdGVkIGxhcHBpbmcgc2hvcmVsaW5lIHN1cmYgd2F2ZXMgYXJvdW5kIGlzbGFuZHNcbiAgICAgICAgICBmbG9hdCBzdXJmV2F2ZSA9IHNpbihzdXJmTWFzayAqIDE2LjAgKyB0ICogMi42ICsgbkEgKiAzLjIpICogMC41ICsgMC41O1xuICAgICAgICAgIGZsb2F0IHNob3JlRm9hbSA9IHNtb290aHN0ZXAoMC4xNCwgMC45MCwgc3VyZk1hc2spICogc21vb3Roc3RlcCgwLjMwLCAwLjc2LCBzdXJmV2F2ZSArIHN1cmZNYXNrICogMC40NCkgKiAwLjg2O1xuXG4gICAgICAgICAgZmxvYXQgdG90YWxGb2FtID0gY2xhbXAod2hpdGVjYXAgKyB3aXNwICsgc2hvcmVGb2FtLCAwLjAsIDAuOTApO1xuICAgICAgICAgIHZlYzMgZm9hbVRpbnQgPSBtaXgodUZvYW1Db2xvciwgdmVjMygwLjcyLCAwLjg0LCAwLjkyKSwgdlN0b3JtRmFjdG9yICogMC40NSk7XG4gICAgICAgICAgY29sID0gbWl4KGNvbCwgZm9hbVRpbnQsIHRvdGFsRm9hbSk7XG5cbiAgICAgICAgICAvLyBPdXRlciB3b3JsZCBib3JkZXIgcmVlZiBkYXJrZW5pbmdcbiAgICAgICAgICBmbG9hdCBlZGdlID0gc21vb3Roc3RlcCh1V29ybGRIYWxmIC0gOC4wLCB1V29ybGRIYWxmICsgNDIuMCwgbWF4KGFicyhwLngpLCBhYnMocC55KSkpO1xuICAgICAgICAgIGNvbCA9IG1peChjb2wsIHVBYnlzc0NvbG9yICogMC41NSwgZWRnZSk7XG5cbiAgICAgICAgICAvLyBBcHBseSBleHBvbmVudGlhbCBkaXN0YW5jZSBmb2cgbWF0Y2hpbmcgc2NlbmUuZm9nIGZvciBzZWFtbGVzcyBob3Jpem9uIGJsZW5kaW5nXG4gICAgICAgICAgZmxvYXQgY2FtRGlzdCA9IGxlbmd0aChjYW1lcmFQb3NpdGlvbiAtIHZXb3JsZFBvcyk7XG4gICAgICAgICAgZmxvYXQgZm9nRmFjdG9yID0gMS4wIC0gZXhwKC11Rm9nRGVuc2l0eSAqIHVGb2dEZW5zaXR5ICogY2FtRGlzdCAqIGNhbURpc3QpO1xuICAgICAgICAgIGNvbCA9IG1peChjb2wsIHVGb2dDb2xvciwgY2xhbXAoZm9nRmFjdG9yLCAwLjAsIDEuMCkpO1xuXG4gICAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNChjb2wsIDEuMCk7XG4gICAgICAgICAgI2luY2x1ZGUgPHRvbmVtYXBwaW5nX2ZyYWdtZW50PlxuICAgICAgICAgICNpbmNsdWRlIDxjb2xvcnNwYWNlX2ZyYWdtZW50PlxuICAgICAgICB9XG4gICAgICBgLFxuICAgIH0pO1xuICAgIGNvbnN0IG9jZWFuID0gbmV3IFRIUkVFLk1lc2gob2NlYW5HZW8sIHRoaXMub2NlYW5NYXQpO1xuICAgIG9jZWFuLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgIHRoaXMuc2NlbmUuYWRkKG9jZWFuKTtcblxuICAgIC8vIFByZS1hbGxvY2F0ZSBwYXJ0aWNsZSBwb29sIChubyBydW50aW1lIHNoYWRlciByZWNvbXBpbGVzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTMwOyBpKyspIHtcbiAgICAgIGNvbnN0IG0gPSBuZXcgVEhSRUUuTWVzaCh0aGlzLnNwYXJrR2VvLCB0aGlzLmdvbGRNYXQpO1xuICAgICAgbS52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLnNjZW5lLmFkZChtKTtcbiAgICAgIHRoaXMucGFydGljbGVzLnB1c2goeyBtZXNoOiBtLCB2eDogMCwgdnk6IDAsIHZ6OiAwLCBsaWZlOiAwLCBtYXhMaWZlOiAxLCBncmF2aXR5OiA5LCBzY2FsZTA6IDEgfSk7XG4gICAgfVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTY7IGkrKykge1xuICAgICAgY29uc3QgYm0gPSBuZXcgVEhSRUUuTWVzaCh0aGlzLmJhbGxHZW8sIHRoaXMuYmFsbE1hdCk7XG4gICAgICBibS52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLnNjZW5lLmFkZChibSk7XG4gICAgICB0aGlzLmNhbm5vbmJhbGxzLnB1c2goeyBtZXNoOiBibSwgeDogMCwgeTogMCwgejogMCwgdng6IDAsIHZ5OiAwLCB2ejogMCwgbGlmZTogMCB9KTtcbiAgICB9XG4gIH1cblxuICBwcml2YXRlIGJha2VTaG9yZVRleHR1cmUoc2ltOiBHYW1lU2ltdWxhdGlvbik6IHZvaWQge1xuICAgIGNvbnN0IHNpemUgPSAyNTY7XG4gICAgY29uc3QgZGF0YSA9IHRoaXMuc2hvcmVUZXh0dXJlLmltYWdlLmRhdGEgYXMgVWludDhBcnJheTtcbiAgICBjb25zdCBleHRlbnQgPSBXT1JMRF9IQUxGX1NJWkUgKyA0NDtcbiAgICBjb25zdCBhbGxJc2xhbmRzOiBBcnJheTx7IHg6IG51bWJlcjsgejogbnVtYmVyOyByOiBudW1iZXIgfT4gPSBbXTtcbiAgICBmb3IgKGNvbnN0IGlzbCBvZiBzaW0uaXNsYW5kcykgYWxsSXNsYW5kcy5wdXNoKHsgeDogaXNsLngsIHo6IGlzbC56LCByOiBpc2wucmFkaXVzIH0pO1xuICAgIGZvciAoY29uc3QgdGkgb2Ygc2ltLnRyZWFzdXJlSXNsYW5kcykgYWxsSXNsYW5kcy5wdXNoKHsgeDogdGkueCwgejogdGkueiwgcjogdGkucmFkaXVzIH0pO1xuXG4gICAgZm9yIChsZXQgeSA9IDA7IHkgPCBzaXplOyB5KyspIHtcbiAgICAgIGNvbnN0IHd6ID0gKCh5ICsgMC41KSAvIHNpemUgLSAwLjUpICogZXh0ZW50ICogMjtcbiAgICAgIGZvciAobGV0IHggPSAwOyB4IDwgc2l6ZTsgeCsrKSB7XG4gICAgICAgIGNvbnN0IHd4ID0gKCh4ICsgMC41KSAvIHNpemUgLSAwLjUpICogZXh0ZW50ICogMjtcbiAgICAgICAgbGV0IG1pbkVkZ2VEaXN0ID0gOTk5OTtcbiAgICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBhbGxJc2xhbmRzLmxlbmd0aDsgaSsrKSB7XG4gICAgICAgICAgY29uc3QgaXNsID0gYWxsSXNsYW5kc1tpXTtcbiAgICAgICAgICBjb25zdCBkID0gTWF0aC5oeXBvdCh3eCAtIGlzbC54LCB3eiAtIGlzbC56KSAtIGlzbC5yO1xuICAgICAgICAgIGlmIChkIDwgbWluRWRnZURpc3QpIG1pbkVkZ2VEaXN0ID0gZDtcbiAgICAgICAgfVxuICAgICAgICAvLyBSOiBzaGFsbG93IHR1cnF1b2lzZSBsYWdvb24gc2hlbGYgKGV4dGVuZHMgMjYgdW5pdHMgYmV5b25kIHNob3JlbGluZSlcbiAgICAgICAgY29uc3Qgc2hhbGxvdyA9IE1hdGgubWF4KDAsIE1hdGgubWluKDEsIDEgLSBNYXRoLm1heCgwLCBtaW5FZGdlRGlzdCkgLyAyNi4wKSk7XG4gICAgICAgIC8vIEc6IGZpbmUgYW5pbWF0ZWQgc2hvcmVsaW5lIHN1cmYgZm9hbSBiYW5kIChleHRlbmRzIDYuNSB1bml0cyBmcm9tIHNob3JlbGluZSlcbiAgICAgICAgY29uc3Qgc3VyZiA9IE1hdGgubWF4KDAsIE1hdGgubWluKDEsIDEgLSBNYXRoLm1heCgwLCBtaW5FZGdlRGlzdCkgLyA2LjUpKTtcbiAgICAgICAgLy8gQjogZ2VudGxlIGxhcmdlLXNjYWxlIG9jZWFuIGJhdGh5bWV0cnkgdmFyaWF0aW9uXG4gICAgICAgIGNvbnN0IGJhdGh5ID1cbiAgICAgICAgICAwLjUgK1xuICAgICAgICAgIDAuMjggKiBNYXRoLnNpbih3eCAqIDAuMDE0ICsgd3ogKiAwLjAwOSkgK1xuICAgICAgICAgIDAuMjIgKiBNYXRoLmNvcyh3eCAqIDAuMDExIC0gd3ogKiAwLjAxNyk7XG5cbiAgICAgICAgY29uc3QgaWR4ID0gKHkgKiBzaXplICsgeCkgKiA0O1xuICAgICAgICBkYXRhW2lkeCArIDBdID0gTWF0aC5yb3VuZChzaGFsbG93ICogMjU1KTtcbiAgICAgICAgZGF0YVtpZHggKyAxXSA9IE1hdGgucm91bmQoc3VyZiAqIDI1NSk7XG4gICAgICAgIGRhdGFbaWR4ICsgMl0gPSBNYXRoLnJvdW5kKE1hdGgubWF4KDAsIE1hdGgubWluKDEsIGJhdGh5KSkgKiAyNTUpO1xuICAgICAgICBkYXRhW2lkeCArIDNdID0gMjU1O1xuICAgICAgfVxuICAgIH1cbiAgICB0aGlzLnNob3JlVGV4dHVyZS5uZWVkc1VwZGF0ZSA9IHRydWU7XG4gIH1cblxuICBwdWJsaWMgYXN5bmMgbG9hZEFzc2V0cyhzaW06IEdhbWVTaW11bGF0aW9uKTogUHJvbWlzZTx2b2lkPiB7XG4gICAgdGhpcy5iYWtlU2hvcmVUZXh0dXJlKHNpbSk7XG4gICAgY29uc3QgbG9hZGVyID0gbmV3IEdMVEZMb2FkZXIoKTtcbiAgICBjb25zdCBbc2hpcEdsdGYsIGZvcnRHbHRmLCBwYWxtR2x0ZiwgbW9uc3RlckdsdGZdID0gYXdhaXQgUHJvbWlzZS5hbGwoW1xuICAgICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9zaGlwLmdsYicpLFxuICAgICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9pc2xhbmRfZm9ydC5nbGInKSxcbiAgICAgIGxvYWRlci5sb2FkQXN5bmMoJ2Fzc2V0cy9tb2RlbHMvcGFsbV90cmVlLmdsYicpLFxuICAgICAgbG9hZGVyLmxvYWRBc3luYygnYXNzZXRzL21vZGVscy9zZWFfbW9uc3Rlci5nbGInKSxcbiAgICBdKTtcblxuICAgIC8vIFNldHVwIDIgUGxheWVyIFNoaXBzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCAyOyBpKyspIHtcbiAgICAgIGNvbnN0IGNsb25lID0gc2hpcEdsdGYuc2NlbmUuY2xvbmUodHJ1ZSk7XG4gICAgICBjbG9uZS5zY2FsZS5zZXRTY2FsYXIoMS4zOCk7XG4gICAgICBjbG9uZS50cmF2ZXJzZSgoY2hpbGQpID0+IHtcbiAgICAgICAgaWYgKGNoaWxkIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICAgIGNoaWxkLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNoaWxkLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IG1hdCA9IGNoaWxkLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICAgICAgICAgIGlmIChtYXQgJiYgbWF0Lm5hbWUgPT09ICdUZWFtRmxhZycpIHtcbiAgICAgICAgICAgIGNvbnN0IHRpbnRlZCA9IG1hdC5jbG9uZSgpO1xuICAgICAgICAgICAgdGludGVkLmNvbG9yLnNldEhleChURUFNX0NPTE9SU1tpIGFzIDAgfCAxXSk7XG4gICAgICAgICAgICB0aW50ZWQuZW1pc3NpdmUuc2V0SGV4KFRFQU1fQ09MT1JTW2kgYXMgMCB8IDFdKTtcbiAgICAgICAgICAgIHRpbnRlZC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMjU7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IHRpbnRlZDtcbiAgICAgICAgICB9IGVsc2UgaWYgKG1hdCAmJiBtYXQubmFtZSA9PT0gJ1NhaWxDbG90aCcpIHtcbiAgICAgICAgICAgIGNvbnN0IHNhaWxNYXQgPSBtYXQuY2xvbmUoKTtcbiAgICAgICAgICAgIHNhaWxNYXQuY29sb3Iuc2V0SGV4KGkgPT09IDAgPyAweGZmZjBlNiA6IDB4ZThmNGZmKTtcbiAgICAgICAgICAgIGNoaWxkLm1hdGVyaWFsID0gc2FpbE1hdDtcbiAgICAgICAgICB9XG4gICAgICAgIH1cbiAgICAgIH0pO1xuXG4gICAgICAvLyBUZWFtIHJpbmcgYmVuZWF0aCBzaGlwIG9uIHdhdGVyIGZvciBpbnN0YW50IHNwbGl0LXNjcmVlbiByZWFkYWJpbGl0eVxuICAgICAgY29uc3QgcmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMy40LCA0LjEsIDI0KTtcbiAgICAgIHJpbmdHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgICAgY29uc3QgcmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBURUFNX0NPTE9SU1tpIGFzIDAgfCAxXSxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuNzIsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHJpbmcgPSBuZXcgVEhSRUUuTWVzaChyaW5nR2VvLCByaW5nTWF0KTtcbiAgICAgIHJpbmcucG9zaXRpb24ueSA9IDAuMzU7XG4gICAgICB0aGlzLnNoaXBSb290c1tpXS5hZGQoY2xvbmUsIHJpbmcpO1xuICAgIH1cblxuICAgIC8vIFNldHVwIFByZS1BbGxvY2F0ZWQgQ2FwdHVyZWQgRXNjb3J0IFNoaXBzIChzdXBwb3J0cyBib3RoIHBsYXllcnMgYW5kIGFsbCBBSSBjYXB0YWlucylcbiAgICBjb25zdCBlc2NvcnRSaW5nR2VvID0gbmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgyLjUsIDMuMDUsIDI0KTtcbiAgICBlc2NvcnRSaW5nR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IE1BWF9FU0NPUlRfU0hJUFMgKiAoMiArIE1BWF9BSV9DQVBUQUlOUyk7IGkrKykge1xuICAgICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgY2xvbmUgPSBzaGlwR2x0Zi5zY2VuZS5jbG9uZSh0cnVlKTtcbiAgICAgIGNsb25lLnNjYWxlLnNldFNjYWxhcigxLjA4KTtcbiAgICAgIGxldCBmbGFnTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IFRFQU1fQ09MT1JTWzBdLCByb3VnaG5lc3M6IDAuNSB9KTtcbiAgICAgIGNsb25lLnRyYXZlcnNlKChjaGlsZCkgPT4ge1xuICAgICAgICBpZiAoY2hpbGQgaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgY2hpbGQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY2hpbGQucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY29uc3QgbWF0ID0gY2hpbGQubWF0ZXJpYWwgYXMgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gICAgICAgICAgaWYgKG1hdCAmJiBtYXQubmFtZSA9PT0gJ1RlYW1GbGFnJykge1xuICAgICAgICAgICAgZmxhZ01hdCA9IG1hdC5jbG9uZSgpO1xuICAgICAgICAgICAgZmxhZ01hdC5jb2xvci5zZXRIZXgoVEVBTV9DT0xPUlNbMF0pO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZS5zZXRIZXgoVEVBTV9DT0xPUlNbMF0pO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMzI7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IGZsYWdNYXQ7XG4gICAgICAgICAgfSBlbHNlIGlmIChtYXQgJiYgbWF0Lm5hbWUgPT09ICdTYWlsQ2xvdGgnKSB7XG4gICAgICAgICAgICBjb25zdCBzYWlsTWF0ID0gbWF0LmNsb25lKCk7XG4gICAgICAgICAgICBzYWlsTWF0LmNvbG9yLnNldEhleCgweGY0ZjBlOCk7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IHNhaWxNYXQ7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHJpbmdNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogVEVBTV9DT0xPUlNbMF0sXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjY1LFxuICAgICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCByaW5nID0gbmV3IFRIUkVFLk1lc2goZXNjb3J0UmluZ0dlbywgcmluZ01hdCk7XG4gICAgICByaW5nLnBvc2l0aW9uLnkgPSAwLjM0O1xuICAgICAgcm9vdC5hZGQoY2xvbmUsIHJpbmcpO1xuICAgICAgcm9vdC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcbiAgICAgIHRoaXMuZXNjb3J0VmlzdWFscy5wdXNoKHsgcm9vdCwgZmxhZ01hdCwgcmluZ01hdCwgbGFzdE93bmVyOiAtMSB9KTtcbiAgICB9XG5cbiAgICAvLyBTZXR1cCBQcmUtQWxsb2NhdGVkIFNpbmtpbmcgU2hpcCBQb29sICh1c2VkIGZvciBkZWZlYXRlZCBBSSBzaGlwcyAmIGRpc21pc3NlZCBlc2NvcnRzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMTI7IGkrKykge1xuICAgICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgY2xvbmUgPSBzaGlwR2x0Zi5zY2VuZS5jbG9uZSh0cnVlKTtcbiAgICAgIGxldCBmbGFnTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IFRFQU1fQ09MT1JTWy0xXSwgcm91Z2huZXNzOiAwLjUgfSk7XG4gICAgICBjbG9uZS50cmF2ZXJzZSgoY2hpbGQpID0+IHtcbiAgICAgICAgaWYgKGNoaWxkIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICAgIGNoaWxkLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNoaWxkLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IG1hdCA9IGNoaWxkLm1hdGVyaWFsIGFzIFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsO1xuICAgICAgICAgIGlmIChtYXQgJiYgbWF0Lm5hbWUgPT09ICdUZWFtRmxhZycpIHtcbiAgICAgICAgICAgIGZsYWdNYXQgPSBtYXQuY2xvbmUoKTtcbiAgICAgICAgICAgIGZsYWdNYXQuY29sb3Iuc2V0SGV4KFRFQU1fQ09MT1JTWy0xXSk7XG4gICAgICAgICAgICBmbGFnTWF0LmVtaXNzaXZlLnNldEhleChURUFNX0NPTE9SU1stMV0pO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMjg7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IGZsYWdNYXQ7XG4gICAgICAgICAgfSBlbHNlIGlmIChtYXQgJiYgbWF0Lm5hbWUgPT09ICdTYWlsQ2xvdGgnKSB7XG4gICAgICAgICAgICBjb25zdCBzYWlsTWF0ID0gbWF0LmNsb25lKCk7XG4gICAgICAgICAgICBzYWlsTWF0LmNvbG9yLnNldEhleCgweGVlZjJmNik7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IHNhaWxNYXQ7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIHJvb3QuYWRkKGNsb25lKTtcbiAgICAgIHJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgdGhpcy5zY2VuZS5hZGQocm9vdCk7XG4gICAgICB0aGlzLnNpbmtpbmdTaGlwVmlzdWFscy5wdXNoKHsgcm9vdCwgZmxhZ01hdCwgbGFzdE93bmVyOiAtOTkgfSk7XG4gICAgfVxuXG4gICAgLy8gU2V0dXAgVGFyZ2V0IExvY2stT24gUmV0aWNsZXMgKDEgcGVyIHBsYXllciwgcHJlLWFsbG9jYXRlZCBmb3IgemVybyBydW50aW1lIHNoYWRlciByZWNvbXBpbGVzKVxuICAgIGNvbnN0IGxvY2tPdXRlckdlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoNC41LCA1LjI1LCAzMik7XG4gICAgbG9ja091dGVyR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICBjb25zdCB0aWNrR2VvID0gbmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuNDIsIDAuMTYsIDEuODUpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgMjsgaSsrKSB7XG4gICAgICBjb25zdCBncm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgcmluZyA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgcmV0aWNsZU1hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiBpID09PSAwID8gMHhmZjZiNmIgOiAweDU0YTBmZixcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuOSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IG91dGVyTWVzaCA9IG5ldyBUSFJFRS5NZXNoKGxvY2tPdXRlckdlbywgcmV0aWNsZU1hdCk7XG4gICAgICByaW5nLmFkZChvdXRlck1lc2gpO1xuXG4gICAgICBjb25zdCB0aWNrTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmZkNTRmLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC45NSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICB9KTtcbiAgICAgIGZvciAobGV0IHQgPSAwOyB0IDwgNDsgdCsrKSB7XG4gICAgICAgIGNvbnN0IGFuZyA9ICh0ICogTWF0aC5QSSkgLyAyO1xuICAgICAgICBjb25zdCB0aWNrID0gbmV3IFRIUkVFLk1lc2godGlja0dlbywgdGlja01hdCk7XG4gICAgICAgIHRpY2sucG9zaXRpb24uc2V0KE1hdGguc2luKGFuZykgKiA1LjQsIDAuMDUsIE1hdGguY29zKGFuZykgKiA1LjQpO1xuICAgICAgICB0aWNrLnJvdGF0aW9uLnkgPSBhbmc7XG4gICAgICAgIHJpbmcuYWRkKHRpY2spO1xuICAgICAgfVxuICAgICAgcmluZy5wb3NpdGlvbi55ID0gMC41MjtcbiAgICAgIGdyb3VwLmFkZChyaW5nKTtcbiAgICAgIGdyb3VwLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIHRoaXMuc2NlbmUuYWRkKGdyb3VwKTtcblxuICAgICAgY29uc3QgbGluZVBvc2l0aW9ucyA9IG5ldyBGbG9hdDMyQXJyYXkoNik7XG4gICAgICBjb25zdCBsaW5lR2VvID0gbmV3IFRIUkVFLkJ1ZmZlckdlb21ldHJ5KCk7XG4gICAgICBsaW5lR2VvLnNldEF0dHJpYnV0ZSgncG9zaXRpb24nLCBuZXcgVEhSRUUuQnVmZmVyQXR0cmlidXRlKGxpbmVQb3NpdGlvbnMsIDMpKTtcbiAgICAgIGNvbnN0IGxpbmVNYXQgPSBuZXcgVEhSRUUuTGluZUJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhmZmQ1NGYsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjU1LFxuICAgICAgfSk7XG4gICAgICBjb25zdCBsaW5lID0gbmV3IFRIUkVFLkxpbmUobGluZUdlbywgbGluZU1hdCk7XG4gICAgICBsaW5lLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICAgIGxpbmUudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgdGhpcy5zY2VuZS5hZGQobGluZSk7XG5cbiAgICAgIHRoaXMubG9ja1JldGljbGVzLnB1c2goeyBncm91cCwgcmluZywgbGluZSwgbGluZVBvc2l0aW9ucyB9KTtcbiAgICB9XG5cbiAgICAvLyBTZXR1cCBTdHlsaXplZCBJc2xhbmRzIHdpdGggQmlvbWUgVmFyaWV0eVxuICAgIGNvbnN0IGJpb21lTWF0ZXJpYWxzOiBSZWNvcmQ8XG4gICAgICBJc2xhbmRCaW9tZSxcbiAgICAgIHsgc2FuZDogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7IGdyYXNzOiBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDsgcm9jazogVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwgfVxuICAgID4gPSB7XG4gICAgICB0cm9waWNhbDoge1xuICAgICAgICBzYW5kOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhlOGNmOGUsIHJvdWdobmVzczogMC45IH0pLFxuICAgICAgICBncmFzczogbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4M2I4YzQwLCByb3VnaG5lc3M6IDAuODUgfSksXG4gICAgICAgIHJvY2s6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDZmNzQ3YSwgcm91Z2huZXNzOiAwLjkgfSksXG4gICAgICB9LFxuICAgICAgdm9sY2FuaWM6IHtcbiAgICAgICAgc2FuZDogbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4OGY4MDcwLCByb3VnaG5lc3M6IDAuOTIgfSksXG4gICAgICAgIGdyYXNzOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg0YzU5NGYsIHJvdWdobmVzczogMC44OCB9KSxcbiAgICAgICAgcm9jazogbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4M2I0MDQ4LCByb3VnaG5lc3M6IDAuOTIgfSksXG4gICAgICB9LFxuICAgICAgZW1lcmFsZDoge1xuICAgICAgICBzYW5kOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhlMmQ1YTQsIHJvdWdobmVzczogMC44OCB9KSxcbiAgICAgICAgZ3Jhc3M6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDIyN2Q1Mywgcm91Z2huZXNzOiAwLjg0IH0pLFxuICAgICAgICByb2NrOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg1YTZlNjYsIHJvdWdobmVzczogMC45IH0pLFxuICAgICAgfSxcbiAgICAgIGNvcmFsOiB7XG4gICAgICAgIHNhbmQ6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGYwZDZiMiwgcm91Z2huZXNzOiAwLjg4IH0pLFxuICAgICAgICBncmFzczogbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4NTg5YjUwLCByb3VnaG5lc3M6IDAuODUgfSksXG4gICAgICAgIHJvY2s6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGM2N2M2ZSwgcm91Z2huZXNzOiAwLjg4IH0pLFxuICAgICAgfSxcbiAgICAgIGdvbGRlbjoge1xuICAgICAgICBzYW5kOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHhlZmQwN2EsIHJvdWdobmVzczogMC44OCB9KSxcbiAgICAgICAgZ3Jhc3M6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDdjOTYzOCwgcm91Z2huZXNzOiAwLjg1IH0pLFxuICAgICAgICByb2NrOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg5YzgyNTQsIHJvdWdobmVzczogMC45IH0pLFxuICAgICAgfSxcbiAgICAgIG1pc3R5OiB7XG4gICAgICAgIHNhbmQ6IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGI5YzdjZCwgcm91Z2huZXNzOiAwLjkgfSksXG4gICAgICAgIGdyYXNzOiBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg0NTZiNjQsIHJvdWdobmVzczogMC44NiB9KSxcbiAgICAgICAgcm9jazogbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4NzM4NTkwLCByb3VnaG5lc3M6IDAuOTIgfSksXG4gICAgICB9LFxuICAgIH07XG5cbiAgICBmb3IgKGNvbnN0IGlzbCBvZiBzaW0uaXNsYW5kcykge1xuICAgICAgY29uc3QgZ3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGdyb3VwLnBvc2l0aW9uLnNldChpc2wueCwgMCwgaXNsLnopO1xuICAgICAgY29uc3QgbWF0cyA9IGJpb21lTWF0ZXJpYWxzW2lzbC5iaW9tZV07XG5cbiAgICAgIC8vIFNhbmR5IGJlYWNoIGJhc2VcbiAgICAgIGNvbnN0IGJlYWNoR2VvID0gbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoaXNsLnJhZGl1cyAqIDAuODYsIGlzbC5yYWRpdXMgKiAxLjA0LCAxLjQsIDE0KTtcbiAgICAgIGNvbnN0IGJlYWNoID0gbmV3IFRIUkVFLk1lc2goYmVhY2hHZW8sIG1hdHMuc2FuZCk7XG4gICAgICBiZWFjaC5wb3NpdGlvbi55ID0gMC4zNTtcbiAgICAgIGJlYWNoLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgZ3JvdXAuYWRkKGJlYWNoKTtcblxuICAgICAgLy8gUmFpc2VkIGJpb21lIG1vdW5kXG4gICAgICBjb25zdCBoaWxsSGVpZ2h0ID0gaXNsLmJpb21lID09PSAndm9sY2FuaWMnID8gMy4wIDogaXNsLmJpb21lID09PSAnbWlzdHknID8gMi43IDogMi4yO1xuICAgICAgY29uc3QgaGlsbEdlbyA9IG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KGlzbC5yYWRpdXMgKiAwLjU0LCBpc2wucmFkaXVzICogMC44MiwgaGlsbEhlaWdodCwgMTIpO1xuICAgICAgY29uc3QgaGlsbCA9IG5ldyBUSFJFRS5NZXNoKGhpbGxHZW8sIG1hdHMuZ3Jhc3MpO1xuICAgICAgaGlsbC5wb3NpdGlvbi55ID0gMS4wNSArIGhpbGxIZWlnaHQgKiAwLjMyO1xuICAgICAgaGlsbC5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgIGhpbGwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBncm91cC5hZGQoaGlsbCk7XG5cbiAgICAgIC8vIERlY29yYXRpdmUgcm9jayBvdXRjcm9wXG4gICAgICBjb25zdCByb2NrR2VvID0gbmV3IFRIUkVFLkRvZGVjYWhlZHJvbkdlb21ldHJ5KGlzbC5yYWRpdXMgKiAoaXNsLmJpb21lID09PSAndm9sY2FuaWMnID8gMC4yOCA6IDAuMjIpLCAwKTtcbiAgICAgIGNvbnN0IHJvY2sgPSBuZXcgVEhSRUUuTWVzaChyb2NrR2VvLCBtYXRzLnJvY2spO1xuICAgICAgcm9jay5wb3NpdGlvbi5zZXQoLWlzbC5yYWRpdXMgKiAwLjQyLCBpc2wuYmlvbWUgPT09ICd2b2xjYW5pYycgPyAyLjkgOiAyLjMsIGlzbC5yYWRpdXMgKiAwLjI2KTtcbiAgICAgIHJvY2suc2NhbGUuc2V0KDEuMiwgaXNsLmJpb21lID09PSAndm9sY2FuaWMnID8gMS4zNSA6IDAuODUsIDEuMCk7XG4gICAgICByb2NrLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgZ3JvdXAuYWRkKHJvY2spO1xuXG4gICAgICAvLyBTdHJvbmdob2xkIEZvcnQgKyBEb2NrIG9yaWVudGVkIGFsb25nIGRvY2tBbmdsZVxuICAgICAgY29uc3QgZm9ydCA9IGZvcnRHbHRmLnNjZW5lLmNsb25lKHRydWUpO1xuICAgICAgZm9ydC5zY2FsZS5zZXRTY2FsYXIoMS4zNSk7XG4gICAgICBmb3J0LnBvc2l0aW9uLnNldChcbiAgICAgICAgTWF0aC5jb3MoaXNsLmRvY2tBbmdsZSkgKiAoaXNsLnJhZGl1cyAqIDAuNTYpLFxuICAgICAgICAwLjU1LFxuICAgICAgICBNYXRoLnNpbihpc2wuZG9ja0FuZ2xlKSAqIChpc2wucmFkaXVzICogMC41NiksXG4gICAgICApO1xuICAgICAgLy8gRm9ydCBwaWVyIGZhY2VzIC1aIGxvY2FsbHk7IHJvdGF0ZSBzbyAtWiBwb2ludHMgYWxvbmcgKGNvcyhkb2NrQW5nbGUpLCBzaW4oZG9ja0FuZ2xlKSlcbiAgICAgIGZvcnQucm90YXRpb24ueSA9IE1hdGguYXRhbjIoLU1hdGguY29zKGlzbC5kb2NrQW5nbGUpLCAtTWF0aC5zaW4oaXNsLmRvY2tBbmdsZSkpO1xuXG4gICAgICBsZXQgZmxhZ01hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiBURUFNX0NPTE9SU1stMV0sIHJvdWdobmVzczogMC41IH0pO1xuICAgICAgZm9ydC50cmF2ZXJzZSgoY2hpbGQpID0+IHtcbiAgICAgICAgaWYgKGNoaWxkIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkge1xuICAgICAgICAgIGNoaWxkLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNoaWxkLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICAgIGNvbnN0IG0gPSBjaGlsZC5tYXRlcmlhbCBhcyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbDtcbiAgICAgICAgICBpZiAobSAmJiBtLm5hbWUgPT09ICdGb3J0RmxhZycpIHtcbiAgICAgICAgICAgIGZsYWdNYXQgPSBtLmNsb25lKCk7XG4gICAgICAgICAgICBmbGFnTWF0LmNvbG9yLnNldEhleChURUFNX0NPTE9SU1tpc2wub3duZXJdKTtcbiAgICAgICAgICAgIGZsYWdNYXQuZW1pc3NpdmUuc2V0SGV4KFRFQU1fQ09MT1JTW2lzbC5vd25lcl0pO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMjU7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IGZsYWdNYXQ7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIGdyb3VwLmFkZChmb3J0KTtcblxuICAgICAgLy8gU3R5bGl6ZWQgUGFsbSBUcmVlcyBhcm91bmQgdGhlIGJpb21lICh2YXJpZWQgY291bnQgYnkgYmlvbWUgJiBzaXplKVxuICAgICAgY29uc3QgcGFsbUNvdW50ID0gaXNsLmJpb21lID09PSAndm9sY2FuaWMnID8gMiA6IGlzbC5yYWRpdXMgPj0gMTQgPyA1IDogNDtcbiAgICAgIGZvciAobGV0IHQgPSAwOyB0IDwgcGFsbUNvdW50OyB0KyspIHtcbiAgICAgICAgY29uc3QgYSA9IGlzbC5kb2NrQW5nbGUgKyAxLjIgKyB0ICogKChNYXRoLlBJICogMS40NSkgLyBwYWxtQ291bnQpO1xuICAgICAgICBjb25zdCByID0gaXNsLnJhZGl1cyAqICgwLjQgKyAodCAlIDIpICogMC4xNyk7XG4gICAgICAgIGNvbnN0IHBhbG0gPSBwYWxtR2x0Zi5zY2VuZS5jbG9uZSh0cnVlKTtcbiAgICAgICAgcGFsbS5zY2FsZS5zZXRTY2FsYXIoMC45MiArICh0ICUgMykgKiAwLjE2KTtcbiAgICAgICAgcGFsbS5wb3NpdGlvbi5zZXQoTWF0aC5jb3MoYSkgKiByLCBpc2wuYmlvbWUgPT09ICd2b2xjYW5pYycgPyAyLjc1IDogMi40NSwgTWF0aC5zaW4oYSkgKiByKTtcbiAgICAgICAgcGFsbS5yb3RhdGlvbi55ID0gYSAqIDEuNztcbiAgICAgICAgcGFsbS50cmF2ZXJzZSgoYykgPT4ge1xuICAgICAgICAgIGlmIChjIGluc3RhbmNlb2YgVEhSRUUuTWVzaCkgYy5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgfSk7XG4gICAgICAgIGdyb3VwLmFkZChwYWxtKTtcbiAgICAgIH1cblxuICAgICAgLy8gR2xvd2luZyBEb2NrIFpvbmUgUmluZyBvbiB0aGUgd2F0ZXJcbiAgICAgIGNvbnN0IGRvY2tSaW5nR2VvID0gbmV3IFRIUkVFLlJpbmdHZW9tZXRyeSg0LjIsIDUuMiwgMjgpO1xuICAgICAgZG9ja1JpbmdHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgICAgY29uc3QgZG9ja1JpbmdNYXQgPSBuZXcgVEhSRUUuTWVzaEJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogVEVBTV9DT0xPUlNbaXNsLm93bmVyXSxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuNzIsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IGRvY2tSaW5nID0gbmV3IFRIUkVFLk1lc2goZG9ja1JpbmdHZW8sIGRvY2tSaW5nTWF0KTtcbiAgICAgIGRvY2tSaW5nLnBvc2l0aW9uLnNldChpc2wuZG9ja1ggLSBpc2wueCwgMC40MiwgaXNsLmRvY2taIC0gaXNsLnopO1xuICAgICAgZ3JvdXAuYWRkKGRvY2tSaW5nKTtcblxuICAgICAgLy8gRmxvYXRpbmcgR29sZGVuIFN1cHBseSBJbmRpY2F0b3IgYXQgRG9ja1xuICAgICAgY29uc3QgY3JhdGVHbG93ID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICAgIG5ldyBUSFJFRS5PY3RhaGVkcm9uR2VvbWV0cnkoMC45NSwgMCksXG4gICAgICAgIHRoaXMuZ29sZE1hdCxcbiAgICAgICk7XG4gICAgICBjcmF0ZUdsb3cucG9zaXRpb24uc2V0KGlzbC5kb2NrWCAtIGlzbC54LCAyLjUsIGlzbC5kb2NrWiAtIGlzbC56KTtcbiAgICAgIGNyYXRlR2xvdy52aXNpYmxlID0gZmFsc2U7XG4gICAgICBncm91cC5hZGQoY3JhdGVHbG93KTtcblxuICAgICAgdGhpcy5zY2VuZS5hZGQoZ3JvdXApO1xuICAgICAgdGhpcy5pc2xhbmRWaXN1YWxzLnB1c2goe1xuICAgICAgICBncm91cCxcbiAgICAgICAgZmxhZ01hdCxcbiAgICAgICAgZG9ja1JpbmdNYXQsXG4gICAgICAgIGNyYXRlR2xvdyxcbiAgICAgICAgbGFzdE93bmVyOiBpc2wub3duZXIsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBTZXR1cCBIaWRkZW4gVHJlYXN1cmUgSXNsYW5kcyAoYW5jaWVudCBydWlucywgZ2xvd2luZyBjaGVzdCwgbWlzdCByaW5nLCBnb2xkZW4gc2hpbW1lciBhdXJhKVxuICAgIGNvbnN0IHRyZWFzdXJlU2FuZE1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweGYyZDE3OSwgcm91Z2huZXNzOiAwLjgyLCBtZXRhbG5lc3M6IDAuMTIgfSk7XG4gICAgY29uc3QgdHJlYXN1cmVTdG9uZU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7IGNvbG9yOiAweDNiNDg1Niwgcm91Z2huZXNzOiAwLjg4LCBtZXRhbG5lc3M6IDAuMSB9KTtcbiAgICBjb25zdCBydWluTWFyYmxlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHsgY29sb3I6IDB4Y2FiY2EwLCByb3VnaG5lc3M6IDAuODUsIG1ldGFsbmVzczogMC4wNSB9KTtcbiAgICBjb25zdCBjaGVzdFdvb2RNYXQgPSBuZXcgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWwoeyBjb2xvcjogMHg2YjNiMTgsIHJvdWdobmVzczogMC43MiwgbWV0YWxuZXNzOiAwLjA4IH0pO1xuICAgIGNvbnN0IGNoZXN0VHJpbU1hdCA9IG5ldyBUSFJFRS5NZXNoU3RhbmRhcmRNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmNGM0NGUsXG4gICAgICBlbWlzc2l2ZTogMHg4YTViMDAsXG4gICAgICBlbWlzc2l2ZUludGVuc2l0eTogMC4zNSxcbiAgICAgIHJvdWdobmVzczogMC4yOCxcbiAgICAgIG1ldGFsbmVzczogMC44OCxcbiAgICB9KTtcblxuICAgIGZvciAoY29uc3QgdGkgb2Ygc2ltLnRyZWFzdXJlSXNsYW5kcykge1xuICAgICAgY29uc3QgZ3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGdyb3VwLnBvc2l0aW9uLnNldCh0aS54LCAwLCB0aS56KTtcblxuICAgICAgLy8gR29sZGVuIHNhbmR5IGJlYWNoIGJhc2VcbiAgICAgIGNvbnN0IGJlYWNoID0gbmV3IFRIUkVFLk1lc2goXG4gICAgICAgIG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KHRpLnJhZGl1cyAqIDAuODQsIHRpLnJhZGl1cyAqIDEuMDUsIDEuMzUsIDE0KSxcbiAgICAgICAgdHJlYXN1cmVTYW5kTWF0LFxuICAgICAgKTtcbiAgICAgIGJlYWNoLnBvc2l0aW9uLnkgPSAwLjM1O1xuICAgICAgYmVhY2gucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICBncm91cC5hZGQoYmVhY2gpO1xuXG4gICAgICAvLyBEYXJrIGFuY2llbnQgYmFzYWx0IG1vdW5kXG4gICAgICBjb25zdCBtb3VuZCA9IG5ldyBUSFJFRS5NZXNoKFxuICAgICAgICBuZXcgVEhSRUUuQ3lsaW5kZXJHZW9tZXRyeSh0aS5yYWRpdXMgKiAwLjU0LCB0aS5yYWRpdXMgKiAwLjc4LCAyLjEsIDEyKSxcbiAgICAgICAgdHJlYXN1cmVTdG9uZU1hdCxcbiAgICAgICk7XG4gICAgICBtb3VuZC5wb3NpdGlvbi55ID0gMS41NTtcbiAgICAgIG1vdW5kLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgbW91bmQucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICBncm91cC5hZGQobW91bmQpO1xuXG4gICAgICAvLyBPcmllbnRlZCBzaG9yZSBncm91cCBzbyBydWlucywgY2hlc3QsIGFuZCBkb2NrIHJpbmcgYWxpZ24gY2xlYW5seSB3aXRoIGRvY2tBbmdsZVxuICAgICAgY29uc3Qgc2hvcmVHcm91cCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgc2hvcmVHcm91cC5yb3RhdGlvbi55ID0gTWF0aC5hdGFuMigtTWF0aC5jb3ModGkuZG9ja0FuZ2xlKSwgLU1hdGguc2luKHRpLmRvY2tBbmdsZSkpO1xuICAgICAgZ3JvdXAuYWRkKHNob3JlR3JvdXApO1xuXG4gICAgICAvLyBBbmNpZW50IFN0b25lIFJ1aW5zIEFyY2h3YXkgYmVoaW5kIHRoZSBjaGVzdFxuICAgICAgY29uc3QgcGlsbGFyR2VvID0gbmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC42MiwgMC43OCwgNS4yLCA4KTtcbiAgICAgIGNvbnN0IGxlZnRQaWxsYXIgPSBuZXcgVEhSRUUuTWVzaChwaWxsYXJHZW8sIHJ1aW5NYXJibGVNYXQpO1xuICAgICAgbGVmdFBpbGxhci5wb3NpdGlvbi5zZXQoLTIuNiwgNC40LCAyLjIpO1xuICAgICAgbGVmdFBpbGxhci5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIGxlZnRQaWxsYXIucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICBzaG9yZUdyb3VwLmFkZChsZWZ0UGlsbGFyKTtcblxuICAgICAgY29uc3QgcmlnaHRQaWxsYXIgPSBuZXcgVEhSRUUuTWVzaChwaWxsYXJHZW8sIHJ1aW5NYXJibGVNYXQpO1xuICAgICAgcmlnaHRQaWxsYXIucG9zaXRpb24uc2V0KDIuNiwgNC40LCAyLjIpO1xuICAgICAgcmlnaHRQaWxsYXIuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICByaWdodFBpbGxhci5yZWNlaXZlU2hhZG93ID0gdHJ1ZTtcbiAgICAgIHNob3JlR3JvdXAuYWRkKHJpZ2h0UGlsbGFyKTtcblxuICAgICAgY29uc3QgbGludGVsID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDYuOCwgMS4wNSwgMS40NSksIHJ1aW5NYXJibGVNYXQpO1xuICAgICAgbGludGVsLnBvc2l0aW9uLnNldCgwLCA3LjEsIDIuMik7XG4gICAgICBsaW50ZWwucm90YXRpb24ueiA9IDAuMDQ7XG4gICAgICBsaW50ZWwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBzaG9yZUdyb3VwLmFkZChsaW50ZWwpO1xuXG4gICAgICAvLyBCcm9rZW4gZmxhbmtpbmcgYW5jaWVudCBjb2x1bW5zXG4gICAgICBjb25zdCBicm9rZW5Db2xBID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkN5bGluZGVyR2VvbWV0cnkoMC41LCAwLjYsIDMuMCwgOCksIHJ1aW5NYXJibGVNYXQpO1xuICAgICAgYnJva2VuQ29sQS5wb3NpdGlvbi5zZXQoLTQuNiwgMy4yLCAwLjQpO1xuICAgICAgYnJva2VuQ29sQS5yb3RhdGlvbi56ID0gMC4xNDtcbiAgICAgIGJyb2tlbkNvbEEuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBzaG9yZUdyb3VwLmFkZChicm9rZW5Db2xBKTtcblxuICAgICAgY29uc3QgYnJva2VuQ29sQiA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDAuNDgsIDAuNTgsIDIuNCwgOCksIHJ1aW5NYXJibGVNYXQpO1xuICAgICAgYnJva2VuQ29sQi5wb3NpdGlvbi5zZXQoNC41LCAyLjksIC0wLjQpO1xuICAgICAgYnJva2VuQ29sQi5yb3RhdGlvbi56ID0gLTAuMTg7XG4gICAgICBicm9rZW5Db2xCLmNhc3RTaGFkb3cgPSB0cnVlO1xuICAgICAgc2hvcmVHcm91cC5hZGQoYnJva2VuQ29sQik7XG5cbiAgICAgIC8vIFN0ZXBwZWQgc3RvbmUgYWx0YXIgb24gdGhlIHNob3JlXG4gICAgICBjb25zdCBwZWRlc3RhbCA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDIuNCwgMi45LCAwLjksIDgpLCBydWluTWFyYmxlTWF0KTtcbiAgICAgIHBlZGVzdGFsLnBvc2l0aW9uLnNldCgwLCAyLjU1LCAtMi40KTtcbiAgICAgIHBlZGVzdGFsLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgcGVkZXN0YWwuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBzaG9yZUdyb3VwLmFkZChwZWRlc3RhbCk7XG5cbiAgICAgIC8vIEdsb3dpbmcgVHJlYXN1cmUgQ2hlc3Qgb24gdGhlIHNob3JlIGFsdGFyXG4gICAgICBjb25zdCBjaGVzdFJvb3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGNoZXN0Um9vdC5wb3NpdGlvbi5zZXQoMCwgMy4wLCAtMi40KTtcbiAgICAgIHNob3JlR3JvdXAuYWRkKGNoZXN0Um9vdCk7XG5cbiAgICAgIGNvbnN0IGNoZXN0QmFzZSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5Cb3hHZW9tZXRyeSgyLjUsIDEuMzUsIDEuNyksIGNoZXN0V29vZE1hdCk7XG4gICAgICBjaGVzdEJhc2UucG9zaXRpb24ueSA9IDAuNjg7XG4gICAgICBjaGVzdEJhc2UuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICBjaGVzdFJvb3QuYWRkKGNoZXN0QmFzZSk7XG5cbiAgICAgIC8vIEdvbGQgbWV0YWwgc3RyYXBzIG9uIGNoZXN0XG4gICAgICBjb25zdCBzdHJhcEwgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMC4yNCwgMS40LCAxLjc4KSwgY2hlc3RUcmltTWF0KTtcbiAgICAgIHN0cmFwTC5wb3NpdGlvbi5zZXQoLTAuODIsIDAuNjgsIDApO1xuICAgICAgY29uc3Qgc3RyYXBSID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDAuMjQsIDEuNCwgMS43OCksIGNoZXN0VHJpbU1hdCk7XG4gICAgICBzdHJhcFIucG9zaXRpb24uc2V0KDAuODIsIDAuNjgsIDApO1xuICAgICAgY2hlc3RSb290LmFkZChzdHJhcEwsIHN0cmFwUik7XG5cbiAgICAgIC8vIElubmVyIGdsb3dpbmcgZ29sZCBob2FyZFxuICAgICAgY29uc3QgY2hlc3RHbG93TWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmZlMDY2LFxuICAgICAgICBlbWlzc2l2ZTogMHhmZmIzMDAsXG4gICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAxLjgsXG4gICAgICAgIHJvdWdobmVzczogMC4yLFxuICAgICAgICBtZXRhbG5lc3M6IDAuOSxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgZ29sZFBpbGUgPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMi4xNSwgMC40NSwgMS4zNSksIGNoZXN0R2xvd01hdCk7XG4gICAgICBnb2xkUGlsZS5wb3NpdGlvbi55ID0gMS4yNTtcbiAgICAgIGNoZXN0Um9vdC5hZGQoZ29sZFBpbGUpO1xuXG4gICAgICAvLyBIaW5nZWQgY2hlc3QgbGlkIChwaXZvdHMgb3BlbiB3aGVuIGxvb3RlZClcbiAgICAgIGNvbnN0IGxpZFBpdm90ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICBsaWRQaXZvdC5wb3NpdGlvbi5zZXQoMCwgMS4zNSwgMC44NSk7XG4gICAgICBjb25zdCBsaWRNZXNoID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLkJveEdlb21ldHJ5KDIuNTYsIDAuNTgsIDEuNzQpLCBjaGVzdFdvb2RNYXQpO1xuICAgICAgbGlkTWVzaC5wb3NpdGlvbi5zZXQoMCwgMC4yOCwgLTAuODUpO1xuICAgICAgbGlkTWVzaC5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgIGNvbnN0IGxpZFRyaW0gPSBuZXcgVEhSRUUuTWVzaChuZXcgVEhSRUUuQm94R2VvbWV0cnkoMi42MiwgMC4yLCAwLjM0KSwgY2hlc3RUcmltTWF0KTtcbiAgICAgIGxpZFRyaW0ucG9zaXRpb24uc2V0KDAsIDAuMjQsIC0xLjY4KTtcbiAgICAgIGxpZFBpdm90LmFkZChsaWRNZXNoLCBsaWRUcmltKTtcbiAgICAgIGNoZXN0Um9vdC5hZGQobGlkUGl2b3QpO1xuXG4gICAgICAvLyBGbG9hdGluZyBnb2xkZW4gYXJ0aWZhY3QgY3J5c3RhbCBhYm92ZSB0aGUgY2hlc3RcbiAgICAgIGNvbnN0IGZsb2F0aW5nR2VtID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLk9jdGFoZWRyb25HZW9tZXRyeSgwLjksIDApLCBjaGVzdEdsb3dNYXQpO1xuICAgICAgZmxvYXRpbmdHZW0ucG9zaXRpb24uc2V0KDAsIDUuNCwgLTIuNCk7XG4gICAgICBzaG9yZUdyb3VwLmFkZChmbG9hdGluZ0dlbSk7XG5cbiAgICAgIC8vIFN1YnRsZSBHb2xkZW4gU2hpbW1lciBMaWdodCBCZWFtIHJpc2luZyBmcm9tIHRoZSBjaGVzdFxuICAgICAgY29uc3QgYmVhbU1hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgYmxlbmRpbmc6IFRIUkVFLkFkZGl0aXZlQmxlbmRpbmcsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICAgIHVuaWZvcm1zOiB7XG4gICAgICAgICAgdVRpbWU6IHsgdmFsdWU6IDAgfSxcbiAgICAgICAgICB1SW50ZW5zaXR5OiB7IHZhbHVlOiAxLjAgfSxcbiAgICAgICAgICB1Q29sb3I6IHsgdmFsdWU6IG5ldyBUSFJFRS5Db2xvcignI2ZmZDY2YicpIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgdlV2ID0gdXY7XG4gICAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiBtb2RlbFZpZXdNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICAgIH1cbiAgICAgICAgYCxcbiAgICAgICAgZnJhZ21lbnRTaGFkZXI6IGBcbiAgICAgICAgICB1bmlmb3JtIGZsb2F0IHVUaW1lO1xuICAgICAgICAgIHVuaWZvcm0gZmxvYXQgdUludGVuc2l0eTtcbiAgICAgICAgICB1bmlmb3JtIHZlYzMgdUNvbG9yO1xuICAgICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgZmxvYXQgZmFkZVkgPSBzbW9vdGhzdGVwKDAuMCwgMC4xNCwgdlV2LnkpICogKDEuMCAtIHNtb290aHN0ZXAoMC4zNSwgMS4wLCB2VXYueSkpO1xuICAgICAgICAgICAgZmxvYXQgc2hpbW1lciA9IDAuNjUgKyAwLjM1ICogc2luKHZVdi54ICogMTguODQgKyB1VGltZSAqIDIuNCArIHZVdi55ICogNi4wKTtcbiAgICAgICAgICAgIGZsb2F0IGFscGhhID0gZmFkZVkgKiBzaGltbWVyICogMC4yOCAqIHVJbnRlbnNpdHk7XG4gICAgICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KHVDb2xvciwgYWxwaGEpO1xuICAgICAgICAgIH1cbiAgICAgICAgYCxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgYmVhbSA9IG5ldyBUSFJFRS5NZXNoKG5ldyBUSFJFRS5DeWxpbmRlckdlb21ldHJ5KDEuMSwgMi42LCAxNS4wLCAxNiwgMSwgdHJ1ZSksIGJlYW1NYXQpO1xuICAgICAgYmVhbS5wb3NpdGlvbi5zZXQoMCwgMTAuMiwgLTIuNCk7XG4gICAgICBzaG9yZUdyb3VwLmFkZChiZWFtKTtcblxuICAgICAgLy8gU3VidGxlIE15c3RlcmlvdXMgU3dpcmxpbmcgTWlzdCAvIEZvZyBSaW5nIGFyb3VuZCB0aGUgaXNsYW5kIG9uIHRoZSB3YXRlclxuICAgICAgY29uc3QgbWlzdE1hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgICB1VGltZTogeyB2YWx1ZTogMCB9LFxuICAgICAgICAgIHVPcGFjaXR5OiB7IHZhbHVlOiAwLjQyIH0sXG4gICAgICAgICAgdUNvbG9yOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyNjOGY0ZmYnKSB9LFxuICAgICAgICAgIHVHb2xkOiB7IHZhbHVlOiBuZXcgVEhSRUUuQ29sb3IoJyNmZmUyOGEnKSB9LFxuICAgICAgICB9LFxuICAgICAgICB2ZXJ0ZXhTaGFkZXI6IGBcbiAgICAgICAgICB2YXJ5aW5nIHZlYzIgdlBvcztcbiAgICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgICB2UG9zID0gcG9zaXRpb24ueHk7XG4gICAgICAgICAgICBnbF9Qb3NpdGlvbiA9IHByb2plY3Rpb25NYXRyaXggKiBtb2RlbFZpZXdNYXRyaXggKiB2ZWM0KHBvc2l0aW9uLCAxLjApO1xuICAgICAgICAgIH1cbiAgICAgICAgYCxcbiAgICAgICAgZnJhZ21lbnRTaGFkZXI6IGBcbiAgICAgICAgICB1bmlmb3JtIGZsb2F0IHVUaW1lO1xuICAgICAgICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgICAgICAgdW5pZm9ybSB2ZWMzIHVDb2xvcjtcbiAgICAgICAgICB1bmlmb3JtIHZlYzMgdUdvbGQ7XG4gICAgICAgICAgdmFyeWluZyB2ZWMyIHZQb3M7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgZmxvYXQgciA9IGxlbmd0aCh2UG9zKTtcbiAgICAgICAgICAgIGZsb2F0IGFuZyA9IGF0YW4odlBvcy55LCB2UG9zLngpO1xuICAgICAgICAgICAgZmxvYXQgd2lzcCA9IDAuNSArIDAuNSAqIHNpbihhbmcgKiA1LjAgKyB1VGltZSAqIDAuOSArIHNpbihyICogMC40NSAtIHVUaW1lICogMC43KSk7XG4gICAgICAgICAgICBmbG9hdCByYWRpYWwgPSBzbW9vdGhzdGVwKDEwLjAsIDEyLjIsIHIpICogKDEuMCAtIHNtb290aHN0ZXAoMTQuNSwgMTguMiwgcikpO1xuICAgICAgICAgICAgdmVjMyBjb2wgPSBtaXgodUNvbG9yLCB1R29sZCwgd2lzcCAqIDAuNDUpO1xuICAgICAgICAgICAgZ2xfRnJhZ0NvbG9yID0gdmVjNChjb2wsIHJhZGlhbCAqICgwLjQ1ICsgMC41NSAqIHdpc3ApICogdU9wYWNpdHkpO1xuICAgICAgICAgIH1cbiAgICAgICAgYCxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgbWlzdEdlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkodGkucmFkaXVzICogMS4wMiwgdGkucmFkaXVzICogMS44NiwgMzYpO1xuICAgICAgY29uc3QgbWlzdCA9IG5ldyBUSFJFRS5NZXNoKG1pc3RHZW8sIG1pc3RNYXQpO1xuICAgICAgbWlzdC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgICAgbWlzdC5wb3NpdGlvbi55ID0gMC41MjtcbiAgICAgIGdyb3VwLmFkZChtaXN0KTtcblxuICAgICAgLy8gR2xvd2luZyBUcmVhc3VyZSBEb2NrIFJpbmcgb24gdGhlIHdhdGVyXG4gICAgICBjb25zdCBkb2NrUmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMy44LCA0LjksIDI4KTtcbiAgICAgIGRvY2tSaW5nR2VvLnJvdGF0ZVgoLU1hdGguUEkgLyAyKTtcbiAgICAgIGNvbnN0IGRvY2tSaW5nTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4ZmZkNTRmLFxuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgb3BhY2l0eTogMC43OCxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgIH0pO1xuICAgICAgY29uc3QgZG9ja1JpbmcgPSBuZXcgVEhSRUUuTWVzaChkb2NrUmluZ0dlbywgZG9ja1JpbmdNYXQpO1xuICAgICAgZG9ja1JpbmcucG9zaXRpb24uc2V0KDAsIDAuNDQsIC0odGkucmFkaXVzICsgMy4wKSk7XG4gICAgICBzaG9yZUdyb3VwLmFkZChkb2NrUmluZyk7XG5cbiAgICAgIC8vIEFkZCAyIGduYXJsZWQgcGFsbXMgb24gdGhlIGJhY2sgcmlkZ2VcbiAgICAgIGZvciAobGV0IHQgPSAwOyB0IDwgMjsgdCsrKSB7XG4gICAgICAgIGNvbnN0IHBhbG0gPSBwYWxtR2x0Zi5zY2VuZS5jbG9uZSh0cnVlKTtcbiAgICAgICAgcGFsbS5zY2FsZS5zZXRTY2FsYXIoMC44NSArIHQgKiAwLjE0KTtcbiAgICAgICAgcGFsbS5wb3NpdGlvbi5zZXQodCA9PT0gMCA/IC00LjIgOiA0LjIsIDIuMzUsIDQuMCk7XG4gICAgICAgIHBhbG0ucm90YXRpb24ueSA9IHQgKiAyLjQ7XG4gICAgICAgIHBhbG0udHJhdmVyc2UoKGMpID0+IHtcbiAgICAgICAgICBpZiAoYyBpbnN0YW5jZW9mIFRIUkVFLk1lc2gpIGMuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgIH0pO1xuICAgICAgICBzaG9yZUdyb3VwLmFkZChwYWxtKTtcbiAgICAgIH1cblxuICAgICAgdGhpcy5zY2VuZS5hZGQoZ3JvdXApO1xuICAgICAgdGhpcy50cmVhc3VyZVZpc3VhbHMucHVzaCh7XG4gICAgICAgIGdyb3VwLFxuICAgICAgICBzaG9yZUdyb3VwLFxuICAgICAgICBsaWRQaXZvdCxcbiAgICAgICAgY2hlc3RHbG93TWF0LFxuICAgICAgICBkb2NrUmluZ01hdCxcbiAgICAgICAgbWlzdE1hdCxcbiAgICAgICAgYmVhbU1hdCxcbiAgICAgICAgZmxvYXRpbmdHZW0sXG4gICAgICAgIGxpZE9wZW5BbXQ6IDAsXG4gICAgICB9KTtcbiAgICB9XG5cbiAgICAvLyBTZXR1cCBBcnRpY3VsYXRlZCBTZWEgTW9uc3RlcnMgKHByZS1hbGxvY2F0ZSBtYXggcG9vbCBmb3IgQ29tcGV0aXRpdmUgZGlmZmljdWx0eSlcbiAgICBjb25zdCB3YWtlR2VvID0gbmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgxLjgsIDYuMiwgMzIpO1xuICAgIHdha2VHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTU9OU1RFUl9IT01FUy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgaG9tZSA9IE1PTlNURVJfSE9NRVNbaV07XG4gICAgICBjb25zdCByb290ID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICBjb25zdCBjbG9uZSA9IG1vbnN0ZXJHbHRmLnNjZW5lLmNsb25lKHRydWUpO1xuICAgICAgY2xvbmUuc2NhbGUuc2V0U2NhbGFyKDEuMzgpO1xuICAgICAgbGV0IGhlYWQ6IFRIUkVFLk9iamVjdDNEIHwgbnVsbCA9IG51bGw7XG4gICAgICBjb25zdCB0ZW50YWNsZXM6IEFycmF5PHsgb2JqOiBUSFJFRS5PYmplY3QzRDsgYmFzZVJ4OiBudW1iZXI7IGJhc2VSeTogbnVtYmVyOyBiYXNlUno6IG51bWJlciB9PiA9IFtdO1xuICAgICAgY2xvbmUudHJhdmVyc2UoKGMpID0+IHtcbiAgICAgICAgaWYgKGMgaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgYy5jYXN0U2hhZG93ID0gdHJ1ZTtcbiAgICAgICAgICBjLnJlY2VpdmVTaGFkb3cgPSB0cnVlO1xuICAgICAgICB9XG4gICAgICAgIGlmIChjLm5hbWUgPT09ICdLcmFrZW5IZWFkJykge1xuICAgICAgICAgIGhlYWQgPSBjO1xuICAgICAgICB9IGVsc2UgaWYgKGMubmFtZS5zdGFydHNXaXRoKCdUZW50YWNsZV8nKSAmJiAhYy5uYW1lLmluY2x1ZGVzKCdTdWNrZXJzJykpIHtcbiAgICAgICAgICB0ZW50YWNsZXMucHVzaCh7XG4gICAgICAgICAgICBvYmo6IGMsXG4gICAgICAgICAgICBiYXNlUng6IGMucm90YXRpb24ueCxcbiAgICAgICAgICAgIGJhc2VSeTogYy5yb3RhdGlvbi55LFxuICAgICAgICAgICAgYmFzZVJ6OiBjLnJvdGF0aW9uLnosXG4gICAgICAgICAgfSk7XG4gICAgICAgIH1cbiAgICAgIH0pO1xuXG4gICAgICAvLyBGcm90aHkgY2h1cm5pbmcgd2F0ZXIgcmluZyBiZW5lYXRoIGVhY2ggc2VhIG1vbnN0ZXJcbiAgICAgIGNvbnN0IHdha2VNYXQgPSBuZXcgVEhSRUUuU2hhZGVyTWF0ZXJpYWwoe1xuICAgICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgICAgZGVwdGhXcml0ZTogZmFsc2UsXG4gICAgICAgIHNpZGU6IFRIUkVFLkRvdWJsZVNpZGUsXG4gICAgICAgIHVuaWZvcm1zOiB7XG4gICAgICAgICAgdVRpbWU6IHsgdmFsdWU6IGkgKiAxLjMgfSxcbiAgICAgICAgfSxcbiAgICAgICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICAgICAgdmFyeWluZyB2ZWMyIHZQb3M7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgdlBvcyA9IHBvc2l0aW9uLnh6O1xuICAgICAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3NpdGlvbiwgMS4wKTtcbiAgICAgICAgICB9XG4gICAgICAgIGAsXG4gICAgICAgIGZyYWdtZW50U2hhZGVyOiBgXG4gICAgICAgICAgdW5pZm9ybSBmbG9hdCB1VGltZTtcbiAgICAgICAgICB2YXJ5aW5nIHZlYzIgdlBvcztcbiAgICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgICBmbG9hdCByID0gbGVuZ3RoKHZQb3MpO1xuICAgICAgICAgICAgZmxvYXQgYW5nID0gYXRhbih2UG9zLnksIHZQb3MueCk7XG4gICAgICAgICAgICBmbG9hdCBzd2lybCA9IDAuNSArIDAuNSAqIHNpbihhbmcgKiA3LjAgLSB1VGltZSAqIDMuMiArIHIgKiAxLjkpO1xuICAgICAgICAgICAgZmxvYXQgcmlwcGxlID0gMC41ICsgMC41ICogc2luKHIgKiAzLjQgLSB1VGltZSAqIDQuNSArIHN3aXJsICogMi4wKTtcbiAgICAgICAgICAgIGZsb2F0IHJhZGlhbCA9IHNtb290aHN0ZXAoMS44LCAyLjgsIHIpICogKDEuMCAtIHNtb290aHN0ZXAoNC4yLCA2LjIsIHIpKTtcbiAgICAgICAgICAgIGZsb2F0IGZvYW0gPSBzbW9vdGhzdGVwKDAuMzUsIDAuODUsIHJpcHBsZSAqIDAuNjUgKyBzd2lybCAqIDAuMzUpO1xuICAgICAgICAgICAgdmVjMyBjb2wgPSBtaXgodmVjMygwLjE4LCAwLjcyLCAwLjc4KSwgdmVjMygwLjg4LCAwLjk4LCAxLjApLCBmb2FtKTtcbiAgICAgICAgICAgIGdsX0ZyYWdDb2xvciA9IHZlYzQoY29sLCByYWRpYWwgKiAoMC4yOCArIDAuNDUgKiBmb2FtKSk7XG4gICAgICAgICAgfVxuICAgICAgICBgLFxuICAgICAgfSk7XG4gICAgICBjb25zdCB3YWtlTWVzaCA9IG5ldyBUSFJFRS5NZXNoKHdha2VHZW8sIHdha2VNYXQpO1xuICAgICAgd2FrZU1lc2gucG9zaXRpb24ueSA9IDAuNTU7XG4gICAgICByb290LmFkZChjbG9uZSwgd2FrZU1lc2gpO1xuICAgICAgcm9vdC5wb3NpdGlvbi5zZXQoaG9tZS54LCAwLCBob21lLnopO1xuICAgICAgcm9vdC52aXNpYmxlID0gaSA8IHNpbS5tb25zdGVycy5sZW5ndGg7XG4gICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcbiAgICAgIHRoaXMubW9uc3RlclZpc3VhbHMucHVzaCh7IHJvb3QsIGhlYWQsIHRlbnRhY2xlcywgd2FrZU1hdCB9KTtcbiAgICB9XG5cbiAgICAvLyBTZXR1cCBBSSBSaXZhbCBDYXB0YWluIFNoaXBzIChwcmUtYWxsb2NhdGUgdXAgdG8gTUFYX0FJX0NBUFRBSU5TIHdpdGggZGlzdGluY3QgZmxhZyAmIHJpbmcgY29sb3JzKVxuICAgIGNvbnN0IGFpUmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMy4yLCAzLjksIDI0KTtcbiAgICBhaVJpbmdHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX0FJX0NBUFRBSU5TOyBpKyspIHtcbiAgICAgIGNvbnN0IHBhbCA9IEFJX1BBTEVUVEVbaSAlIEFJX1BBTEVUVEUubGVuZ3RoXTtcbiAgICAgIGNvbnN0IHJvb3QgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGNvbnN0IGNsb25lID0gc2hpcEdsdGYuc2NlbmUuY2xvbmUodHJ1ZSk7XG4gICAgICBjbG9uZS5zY2FsZS5zZXRTY2FsYXIoMS4zKTtcbiAgICAgIGNsb25lLnRyYXZlcnNlKChjaGlsZCkgPT4ge1xuICAgICAgICBpZiAoY2hpbGQgaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgY2hpbGQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY2hpbGQucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY29uc3QgbWF0ID0gY2hpbGQubWF0ZXJpYWwgYXMgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gICAgICAgICAgaWYgKG1hdCAmJiBtYXQubmFtZSA9PT0gJ1RlYW1GbGFnJykge1xuICAgICAgICAgICAgY29uc3QgZmxhZ01hdCA9IG1hdC5jbG9uZSgpO1xuICAgICAgICAgICAgZmxhZ01hdC5jb2xvci5zZXRIZXgocGFsLmhleCk7XG4gICAgICAgICAgICBmbGFnTWF0LmVtaXNzaXZlLnNldEhleChwYWwuaGV4KTtcbiAgICAgICAgICAgIGZsYWdNYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjM1O1xuICAgICAgICAgICAgY2hpbGQubWF0ZXJpYWwgPSBmbGFnTWF0O1xuICAgICAgICAgIH0gZWxzZSBpZiAobWF0ICYmIG1hdC5uYW1lID09PSAnU2FpbENsb3RoJykge1xuICAgICAgICAgICAgY29uc3Qgc2FpbE1hdCA9IG1hdC5jbG9uZSgpO1xuICAgICAgICAgICAgc2FpbE1hdC5jb2xvci5zZXRIZXgoMHhlZWYyZjYpO1xuICAgICAgICAgICAgY2hpbGQubWF0ZXJpYWwgPSBzYWlsTWF0O1xuICAgICAgICAgIH1cbiAgICAgICAgfVxuICAgICAgfSk7XG4gICAgICBjb25zdCByaW5nTWF0ID0gbmV3IFRIUkVFLk1lc2hCYXNpY01hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IHBhbC5oZXgsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLjcyLFxuICAgICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCByaW5nID0gbmV3IFRIUkVFLk1lc2goYWlSaW5nR2VvLCByaW5nTWF0KTtcbiAgICAgIHJpbmcucG9zaXRpb24ueSA9IDAuMzU7XG4gICAgICByb290LmFkZChjbG9uZSwgcmluZyk7XG4gICAgICByb290LnZpc2libGUgPSBpIDwgc2ltLmFpQ2FwdGFpbnMubGVuZ3RoO1xuICAgICAgdGhpcy5zY2VuZS5hZGQocm9vdCk7XG4gICAgICB0aGlzLmFpU2hpcFJvb3RzLnB1c2gocm9vdCk7XG4gICAgfVxuXG4gICAgLy8gU2V0dXAgUGVhY2VmdWwgUm9hbWluZyBNZXJjaGFudCBTaGlwcyAoZGlzdGluY3QgZ29sZGVuLWNyZWFtIHNhaWxzLCBlbWVyYWxkIGZsYWcsIGdvbGRlbiB0cmFkZSByaW5nKVxuICAgIGNvbnN0IG1lcmNoYW50UmluZ0dlbyA9IG5ldyBUSFJFRS5SaW5nR2VvbWV0cnkoMy4yLCA0LjAsIDI0KTtcbiAgICBtZXJjaGFudFJpbmdHZW8ucm90YXRlWCgtTWF0aC5QSSAvIDIpO1xuICAgIGNvbnN0IG1lcmNoYW50UmluZ01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICBjb2xvcjogMHhmZmQ1NGYsXG4gICAgICB0cmFuc3BhcmVudDogdHJ1ZSxcbiAgICAgIG9wYWNpdHk6IDAuNzIsXG4gICAgICBzaWRlOiBUSFJFRS5Eb3VibGVTaWRlLFxuICAgIH0pO1xuICAgIGZvciAoY29uc3QgbXMgb2Ygc2ltLm1lcmNoYW50cykge1xuICAgICAgY29uc3Qgcm9vdCA9IG5ldyBUSFJFRS5Hcm91cCgpO1xuICAgICAgY29uc3QgY2xvbmUgPSBzaGlwR2x0Zi5zY2VuZS5jbG9uZSh0cnVlKTtcbiAgICAgIGNsb25lLnNjYWxlLnNldFNjYWxhcigxLjIyKTtcbiAgICAgIGNsb25lLnRyYXZlcnNlKChjaGlsZCkgPT4ge1xuICAgICAgICBpZiAoY2hpbGQgaW5zdGFuY2VvZiBUSFJFRS5NZXNoKSB7XG4gICAgICAgICAgY2hpbGQuY2FzdFNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY2hpbGQucmVjZWl2ZVNoYWRvdyA9IHRydWU7XG4gICAgICAgICAgY29uc3QgbWF0ID0gY2hpbGQubWF0ZXJpYWwgYXMgVEhSRUUuTWVzaFN0YW5kYXJkTWF0ZXJpYWw7XG4gICAgICAgICAgaWYgKG1hdCAmJiBtYXQubmFtZSA9PT0gJ1RlYW1GbGFnJykge1xuICAgICAgICAgICAgY29uc3QgZmxhZ01hdCA9IG1hdC5jbG9uZSgpO1xuICAgICAgICAgICAgZmxhZ01hdC5jb2xvci5zZXRIZXgoMHgyZWNjNzEpO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZS5zZXRIZXgoMHgxYWJjOWMpO1xuICAgICAgICAgICAgZmxhZ01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMzg7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IGZsYWdNYXQ7XG4gICAgICAgICAgfSBlbHNlIGlmIChtYXQgJiYgbWF0Lm5hbWUgPT09ICdTYWlsQ2xvdGgnKSB7XG4gICAgICAgICAgICBjb25zdCBzYWlsTWF0ID0gbWF0LmNsb25lKCk7XG4gICAgICAgICAgICBzYWlsTWF0LmNvbG9yLnNldEhleCgweGZmZjFjNCk7XG4gICAgICAgICAgICBjaGlsZC5tYXRlcmlhbCA9IHNhaWxNYXQ7XG4gICAgICAgICAgfVxuICAgICAgICB9XG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHJpbmcgPSBuZXcgVEhSRUUuTWVzaChtZXJjaGFudFJpbmdHZW8sIG1lcmNoYW50UmluZ01hdCk7XG4gICAgICByaW5nLnBvc2l0aW9uLnkgPSAwLjM1O1xuICAgICAgcm9vdC5hZGQoY2xvbmUsIHJpbmcpO1xuICAgICAgcm9vdC5wb3NpdGlvbi5zZXQobXMueCwgMCwgbXMueik7XG4gICAgICByb290LnJvdGF0aW9uLnkgPSBtcy55YXc7XG4gICAgICB0aGlzLnNjZW5lLmFkZChyb290KTtcbiAgICAgIHRoaXMubWVyY2hhbnRSb290cy5wdXNoKHJvb3QpO1xuICAgIH1cblxuICAgIC8vIFNldHVwIER5bmFtaWMgU3Rvcm0gWm9uZXMgKHByZS1hbGxvY2F0ZSBhbGwgTUFYX1NUT1JNUyA9IDYgZm9yIENvbXBldGl0aXZlIGRpZmZpY3VsdHkpXG4gICAgY29uc3QgcHVmZkdlbyA9IG5ldyBUSFJFRS5TcGhlcmVHZW9tZXRyeSgxLjAsIDE2LCAxMik7XG4gICAgY29uc3QgYXJyb3dTaGFwZSA9IG5ldyBUSFJFRS5Db25lR2VvbWV0cnkoMi40LCA3LjUsIDQpO1xuICAgIGFycm93U2hhcGUucm90YXRlWChNYXRoLlBJIC8gMik7XG5cbiAgICBmb3IgKGxldCBzaSA9IDA7IHNpIDwgTUFYX1NUT1JNUzsgc2krKykge1xuICAgICAgY29uc3QgcyA9IFNUT1JNX0RFRlNbc2ldO1xuICAgICAgY29uc3QgZ3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGdyb3VwLnBvc2l0aW9uLnNldChzLm9yYml0Q2VudGVyWCwgMCwgcy5vcmJpdENlbnRlclopO1xuICAgICAgZ3JvdXAudmlzaWJsZSA9IHNpIDwgc2ltLnN0b3Jtcy5sZW5ndGg7XG5cbiAgICAgIC8vIFN3aXJsaW5nIG9jZWFuIGJvdW5kYXJ5IHJpbmcgKyBtdWx0aS1sYXllcmVkIGNob3BweSBzdG9ybSB3YXZlIHJpbmdzICYgd2luZC1kcml2ZW4gZm9hbVxuICAgICAgY29uc3QgcmluZ01hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgc2lkZTogVEhSRUUuRG91YmxlU2lkZSxcbiAgICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgICB1VGltZTogeyB2YWx1ZTogMCB9LFxuICAgICAgICAgIHVJbnRlbnNpdHk6IHsgdmFsdWU6IDAuODUgfSxcbiAgICAgICAgICB1Rmxhc2g6IHsgdmFsdWU6IDAgfSxcbiAgICAgICAgfSxcbiAgICAgICAgdmVydGV4U2hhZGVyOiBgXG4gICAgICAgICAgdmFyeWluZyB2ZWMyIHZVdjtcbiAgICAgICAgICB2YXJ5aW5nIHZlYzIgdlBvcztcbiAgICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgICB2VXYgPSB1djtcbiAgICAgICAgICAgIHZQb3MgPSBwb3NpdGlvbi54eTtcbiAgICAgICAgICAgIGdsX1Bvc2l0aW9uID0gcHJvamVjdGlvbk1hdHJpeCAqIG1vZGVsVmlld01hdHJpeCAqIHZlYzQocG9zaXRpb24sIDEuMCk7XG4gICAgICAgICAgfVxuICAgICAgICBgLFxuICAgICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICAgIHVuaWZvcm0gZmxvYXQgdVRpbWU7XG4gICAgICAgICAgdW5pZm9ybSBmbG9hdCB1SW50ZW5zaXR5O1xuICAgICAgICAgIHVuaWZvcm0gZmxvYXQgdUZsYXNoO1xuICAgICAgICAgIHZhcnlpbmcgdmVjMiB2VXY7XG4gICAgICAgICAgdmFyeWluZyB2ZWMyIHZQb3M7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgZmxvYXQgciA9IGxlbmd0aCh2UG9zKTtcbiAgICAgICAgICAgIGZsb2F0IGFuZyA9IGF0YW4odlBvcy55LCB2UG9zLngpO1xuICAgICAgICAgICAgLy8gQ3Jpc3Agb3V0ZXIgc3Rvcm0gcGVyaW1ldGVyIGRhc2hlc1xuICAgICAgICAgICAgZmxvYXQgb3V0ZXJCYW5kID0gc21vb3Roc3RlcCgwLjg2LCAwLjkyLCByKSAqICgxLjAgLSBzbW9vdGhzdGVwKDAuOTYsIDEuMCwgcikpO1xuICAgICAgICAgICAgZmxvYXQgZGFzaGVzID0gMC41NSArIDAuNDUgKiBzaW4oYW5nICogMTguMCAtIHVUaW1lICogMi44KTtcblxuICAgICAgICAgICAgLy8gTXVsdGlwbGUgY29uY2VudHJpYyBjaG9wcHkgd2F2ZSByaW5ncyBzdXJnaW5nIG91dHdhcmQvaW53YXJkIGluc2lkZSBzdG9ybVxuICAgICAgICAgICAgZmxvYXQgd2F2ZUEgPSBzaW4ociAqIDI2LjAgLSB1VGltZSAqIDQuNCArIHNpbihhbmcgKiA1LjAgKyB1VGltZSAqIDEuNCkgKiAxLjMpO1xuICAgICAgICAgICAgZmxvYXQgd2F2ZUIgPSBzaW4ociAqIDE3LjAgLSB1VGltZSAqIDMuMSAtIGFuZyAqIDQuMCk7XG4gICAgICAgICAgICBmbG9hdCBjaG9wUmluZ3MgPSBzbW9vdGhzdGVwKDAuNDUsIDAuOTIsIHdhdmVBICogMC42MiArIHdhdmVCICogMC4zOCk7XG5cbiAgICAgICAgICAgIC8vIFN3aXJsaW5nIHN0b3JtIHZvcnRleCBmb2FtIGJhbmRzXG4gICAgICAgICAgICBmbG9hdCBzd2lybCA9IDAuNSArIDAuNSAqIHNpbihhbmcgKiA2LjAgKyByICogMTEuMCAtIHVUaW1lICogMy41KTtcbiAgICAgICAgICAgIGZsb2F0IGlubmVyTWFzayA9IHNtb290aHN0ZXAoMC4xMCwgMC4zMCwgcikgKiAoMS4wIC0gc21vb3Roc3RlcCgwLjc4LCAwLjk2LCByKSk7XG5cbiAgICAgICAgICAgIGZsb2F0IGFscGhhID0gKFxuICAgICAgICAgICAgICBvdXRlckJhbmQgKiAoMC40OCArIDAuNTIgKiBkYXNoZXMpICogMC44NSArXG4gICAgICAgICAgICAgIGlubmVyTWFzayAqIGNob3BSaW5ncyAqIDAuNDQgK1xuICAgICAgICAgICAgICBpbm5lck1hc2sgKiBzd2lybCAqIDAuMjJcbiAgICAgICAgICAgICkgKiB1SW50ZW5zaXR5O1xuXG4gICAgICAgICAgICB2ZWMzIHN0b3JtVGVhbCA9IHZlYzMoMC4zOCwgMC43MiwgMC45Mik7XG4gICAgICAgICAgICB2ZWMzIGZvYW1XaGl0ZSA9IHZlYzMoMC44NCwgMC45NSwgMS4wKTtcbiAgICAgICAgICAgIHZlYzMgY29sID0gbWl4KHN0b3JtVGVhbCwgZm9hbVdoaXRlLCBjbGFtcChjaG9wUmluZ3MgKiAwLjY4ICsgb3V0ZXJCYW5kICogMC4zMCArIHVGbGFzaCAqIDAuODUsIDAuMCwgMS4wKSk7XG4gICAgICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KGNvbCwgY2xhbXAoYWxwaGEgKyB1Rmxhc2ggKiAwLjIwICogaW5uZXJNYXNrLCAwLjAsIDAuOTApKTtcbiAgICAgICAgICB9XG4gICAgICAgIGAsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IHJpbmdNZXNoID0gbmV3IFRIUkVFLk1lc2gobmV3IFRIUkVFLlJpbmdHZW9tZXRyeSgwLjEwLCAxLjAsIDU2KSwgcmluZ01hdCk7XG4gICAgICByaW5nTWVzaC5yb3RhdGlvbi54ID0gLU1hdGguUEkgLyAyO1xuICAgICAgcmluZ01lc2guc2NhbGUuc2V0U2NhbGFyKHMucmFkaXVzKTtcbiAgICAgIHJpbmdNZXNoLnBvc2l0aW9uLnkgPSAwLjYyO1xuICAgICAgZ3JvdXAuYWRkKHJpbmdNZXNoKTtcblxuICAgICAgLy8gU3VidGxlIHRyYW5zbHVjZW50IHdpbmQtZGlyZWN0aW9uIGNoZXZyb24gZmxvYXRpbmcganVzdCBhYm92ZSB3YXRlciBpbnNpZGUgc3Rvcm1cbiAgICAgIGNvbnN0IHdpbmRBcnJvd01hdCA9IG5ldyBUSFJFRS5NZXNoQmFzaWNNYXRlcmlhbCh7XG4gICAgICAgIGNvbG9yOiAweDhiZTJmZixcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuMjQsXG4gICAgICAgIGRlcHRoV3JpdGU6IGZhbHNlLFxuICAgICAgfSk7XG4gICAgICBjb25zdCB3aW5kQXJyb3cgPSBuZXcgVEhSRUUuTWVzaChhcnJvd1NoYXBlLCB3aW5kQXJyb3dNYXQpO1xuICAgICAgd2luZEFycm93LnBvc2l0aW9uLnkgPSAxLjY1O1xuICAgICAgd2luZEFycm93LnNjYWxlLnNldCgxLjEsIDAuMjUsIDEuMik7XG4gICAgICBncm91cC5hZGQod2luZEFycm93KTtcblxuICAgICAgLy8gVm9sdW1ldHJpYywgbXVsdGktbGF5ZXJlZCAzRCBwdWZmeSBzdG9ybSBjbG91ZHMgKGRhcmsgc2xhdGUvaW5kaWdvIGxvd2VyIGJhc2UgKyBiaWxsb3dpbmcgdXBwZXIgcHVmZnMpXG4gICAgICBjb25zdCBjbG91ZEdyb3VwID0gbmV3IFRIUkVFLkdyb3VwKCk7XG4gICAgICBjb25zdCB1cHBlckNsb3VkR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcblxuICAgICAgY29uc3QgY2xvdWRCYXNlTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4MWUyYjQ0LFxuICAgICAgICBlbWlzc2l2ZTogMHgzYjU5N2QsXG4gICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjE2LFxuICAgICAgICByb3VnaG5lc3M6IDAuOTYsXG4gICAgICAgIG1ldGFsbmVzczogMC4wNCxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuNzYsXG4gICAgICB9KTtcbiAgICAgIGNvbnN0IGNsb3VkVG9wTWF0ID0gbmV3IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsKHtcbiAgICAgICAgY29sb3I6IDB4Mzg0ZTcwLFxuICAgICAgICBlbWlzc2l2ZTogMHg3MzliYzcsXG4gICAgICAgIGVtaXNzaXZlSW50ZW5zaXR5OiAwLjE4LFxuICAgICAgICByb3VnaG5lc3M6IDAuOTIsXG4gICAgICAgIG1ldGFsbmVzczogMC4wNCxcbiAgICAgICAgdHJhbnNwYXJlbnQ6IHRydWUsXG4gICAgICAgIG9wYWNpdHk6IDAuNjQsXG4gICAgICB9KTtcblxuICAgICAgY29uc3QgYWRkQ2xvdWRDbHVzdGVyID0gKFxuICAgICAgICB0YXJnZXQ6IFRIUkVFLkdyb3VwLFxuICAgICAgICBtYXQ6IFRIUkVFLk1lc2hTdGFuZGFyZE1hdGVyaWFsLFxuICAgICAgICBjeDogbnVtYmVyLFxuICAgICAgICBjeTogbnVtYmVyLFxuICAgICAgICBjejogbnVtYmVyLFxuICAgICAgICBiYXNlUmFkOiBudW1iZXIsXG4gICAgICAgIHNlZWQ6IG51bWJlcixcbiAgICAgICkgPT4ge1xuICAgICAgICAvLyBDb3JlIHB1ZmZ5IGN1bXVsdXMgc3BoZXJlICsgNCBvdmVybGFwcGluZyBsb2JlZCBwdWZmcyBmb3IgdHJ1ZSAzRCB2b2x1bWVcbiAgICAgICAgY29uc3QgcHVmZnM6IEFycmF5PFtudW1iZXIsIG51bWJlciwgbnVtYmVyLCBudW1iZXIsIG51bWJlcl0+ID0gW1xuICAgICAgICAgIFswLCAwLCAwLCBiYXNlUmFkLCAwLjkyXSxcbiAgICAgICAgICBbYmFzZVJhZCAqIDAuNzIsIC1iYXNlUmFkICogMC4xNCwgYmFzZVJhZCAqIDAuMjgsIGJhc2VSYWQgKiAwLjc4LCAwLjg2XSxcbiAgICAgICAgICBbLWJhc2VSYWQgKiAwLjY4LCAtYmFzZVJhZCAqIDAuMTAsIC1iYXNlUmFkICogMC4yNSwgYmFzZVJhZCAqIDAuODIsIDAuODhdLFxuICAgICAgICAgIFtiYXNlUmFkICogMC4xOCwgYmFzZVJhZCAqIDAuNDIsIC1iYXNlUmFkICogMC40NSwgYmFzZVJhZCAqIDAuNjgsIDEuMDVdLFxuICAgICAgICAgIFstYmFzZVJhZCAqIDAuMjUsIGJhc2VSYWQgKiAwLjM2LCBiYXNlUmFkICogMC41MiwgYmFzZVJhZCAqIDAuNjQsIDAuOThdLFxuICAgICAgICBdO1xuICAgICAgICBjb25zdCByb3RZID0gc2VlZCAqIDEuNzM7XG4gICAgICAgIGNvbnN0IGNvc1IgPSBNYXRoLmNvcyhyb3RZKTtcbiAgICAgICAgY29uc3Qgc2luUiA9IE1hdGguc2luKHJvdFkpO1xuICAgICAgICBmb3IgKGxldCBwID0gMDsgcCA8IHB1ZmZzLmxlbmd0aDsgcCsrKSB7XG4gICAgICAgICAgY29uc3QgW294LCBveSwgb3osIHJhZCwgeVN0cmV0Y2hdID0gcHVmZnNbcF07XG4gICAgICAgICAgY29uc3QgcnggPSBveCAqIGNvc1IgLSBveiAqIHNpblI7XG4gICAgICAgICAgY29uc3QgcnogPSBveCAqIHNpblIgKyBveiAqIGNvc1I7XG4gICAgICAgICAgY29uc3QgbSA9IG5ldyBUSFJFRS5NZXNoKHB1ZmZHZW8sIG1hdCk7XG4gICAgICAgICAgbS5wb3NpdGlvbi5zZXQoY3ggKyByeCwgY3kgKyBveSwgY3ogKyByeik7XG4gICAgICAgICAgbS5zY2FsZS5zZXQocmFkICogMS4wOCwgcmFkICogeVN0cmV0Y2gsIHJhZCAqIDEuMDIpO1xuICAgICAgICAgIG0ucm90YXRpb24uc2V0KHNlZWQgKiAwLjQgKyBwLCByb3RZICsgcCAqIDAuNiwgMCk7XG4gICAgICAgICAgdGFyZ2V0LmFkZChtKTtcbiAgICAgICAgfVxuICAgICAgfTtcblxuICAgICAgLy8gTG93ZXIgZGFyayBzdG9ybS13YWxsIGNsb3VkIGJhbmsgZnJhbWluZyB0aGUgc3Rvcm0gcGVyaW1ldGVyICYgbWlkLXJpbmdcbiAgICAgIGNvbnN0IGJhc2VDbHVzdGVyQ291bnQgPSAxMjtcbiAgICAgIGZvciAobGV0IGMgPSAwOyBjIDwgYmFzZUNsdXN0ZXJDb3VudDsgYysrKSB7XG4gICAgICAgIGNvbnN0IGFuZyA9IChjIC8gYmFzZUNsdXN0ZXJDb3VudCkgKiBNYXRoLlBJICogMiArIHNpICogMC40O1xuICAgICAgICBjb25zdCBkaXN0ID0gcy5yYWRpdXMgKiAoYyAlIDMgPT09IDAgPyAwLjUwIDogYyAlIDMgPT09IDEgPyAwLjcwIDogMC44OCk7XG4gICAgICAgIGNvbnN0IHJhZCA9IDQuNiArIChjICUgMykgKiAxLjA1O1xuICAgICAgICBhZGRDbG91ZENsdXN0ZXIoXG4gICAgICAgICAgY2xvdWRHcm91cCxcbiAgICAgICAgICBjbG91ZEJhc2VNYXQsXG4gICAgICAgICAgTWF0aC5jb3MoYW5nKSAqIGRpc3QsXG4gICAgICAgICAgMTcuNSArIChjICUgMykgKiAxLjgsXG4gICAgICAgICAgTWF0aC5zaW4oYW5nKSAqIGRpc3QsXG4gICAgICAgICAgcmFkLFxuICAgICAgICAgIGMgKyBzaSAqIDcsXG4gICAgICAgICk7XG4gICAgICB9XG5cbiAgICAgIC8vIFVwcGVyIGJpbGxvd2luZyBhbnZpbC9jdW11bHVzIHB1ZmZzIChzbGlnaHRseSBoaWdoZXIsIGNvdW50ZXItcm90YXRpbmcgZm9yIG9yZ2FuaWMgbW90aW9uKVxuICAgICAgY29uc3QgdG9wQ2x1c3RlckNvdW50ID0gOTtcbiAgICAgIGZvciAobGV0IGMgPSAwOyBjIDwgdG9wQ2x1c3RlckNvdW50OyBjKyspIHtcbiAgICAgICAgY29uc3QgYW5nID0gKGMgLyB0b3BDbHVzdGVyQ291bnQpICogTWF0aC5QSSAqIDIgKyAwLjM1ICsgc2kgKiAwLjU7XG4gICAgICAgIGNvbnN0IGRpc3QgPSBzLnJhZGl1cyAqIChjICUgMiA9PT0gMCA/IDAuNDYgOiAwLjcyKTtcbiAgICAgICAgY29uc3QgcmFkID0gNC4yICsgKChjICsgMSkgJSAzKSAqIDAuOTU7XG4gICAgICAgIGFkZENsb3VkQ2x1c3RlcihcbiAgICAgICAgICB1cHBlckNsb3VkR3JvdXAsXG4gICAgICAgICAgY2xvdWRUb3BNYXQsXG4gICAgICAgICAgTWF0aC5jb3MoYW5nKSAqIGRpc3QsXG4gICAgICAgICAgMjIuMiArIChjICUgMikgKiAxLjgsXG4gICAgICAgICAgTWF0aC5zaW4oYW5nKSAqIGRpc3QsXG4gICAgICAgICAgcmFkLFxuICAgICAgICAgIGMgKyAzMSArIHNpICogNSxcbiAgICAgICAgKTtcbiAgICAgIH1cblxuICAgICAgZ3JvdXAuYWRkKGNsb3VkR3JvdXAsIHVwcGVyQ2xvdWRHcm91cCk7XG5cbiAgICAgIC8vIERlbnNlIEdQVS1hbmltYXRlZCBzbGFudGVkIHJhaW4gc3RyZWFrcyBpbnNpZGUgdGhlIHN0b3JtIGN5bGluZGVyIChhbGlnbmVkIHdpdGggd2luZCBkaXJlY3Rpb24pXG4gICAgICBjb25zdCByYWluR3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGNvbnN0IGRyb3BDb3VudCA9IDQyMDtcbiAgICAgIGNvbnN0IHJhaW5Qb3NpdGlvbnMgPSBuZXcgRmxvYXQzMkFycmF5KGRyb3BDb3VudCAqIDYpO1xuICAgICAgY29uc3QgcmFpblNlZWRzID0gbmV3IEZsb2F0MzJBcnJheShkcm9wQ291bnQgKiAyKTtcbiAgICAgIGZvciAobGV0IHIgPSAwOyByIDwgZHJvcENvdW50OyByKyspIHtcbiAgICAgICAgY29uc3QgYW5nID0gTWF0aC5yYW5kb20oKSAqIE1hdGguUEkgKiAyO1xuICAgICAgICBjb25zdCByYWQgPSBNYXRoLnNxcnQoTWF0aC5yYW5kb20oKSkgKiAocy5yYWRpdXMgKiAwLjk0KTtcbiAgICAgICAgY29uc3QgcnggPSBNYXRoLmNvcyhhbmcpICogcmFkO1xuICAgICAgICBjb25zdCByeiA9IE1hdGguc2luKGFuZykgKiByYWQ7XG4gICAgICAgIGNvbnN0IHNlZWQgPSBNYXRoLnJhbmRvbSgpO1xuICAgICAgICBjb25zdCBzdHJlYWtMZW4gPSAyLjYgKyBNYXRoLnJhbmRvbSgpICogMS42O1xuICAgICAgICAvLyBUb3AgdmVydGV4IG9mIGFuZ2xlZCByYWluIHN0cmVha1xuICAgICAgICByYWluUG9zaXRpb25zW3IgKiA2ICsgMF0gPSByeDtcbiAgICAgICAgcmFpblBvc2l0aW9uc1tyICogNiArIDFdID0gc3RyZWFrTGVuO1xuICAgICAgICByYWluUG9zaXRpb25zW3IgKiA2ICsgMl0gPSByejtcbiAgICAgICAgLy8gQm90dG9tIHZlcnRleCBvZiBzdHJlYWsgKHNsYW50ZWQgYWxvbmcgbG9jYWwgK1ogd2luZCBkaXJlY3Rpb24pXG4gICAgICAgIHJhaW5Qb3NpdGlvbnNbciAqIDYgKyAzXSA9IHJ4ICsgMC4zNTtcbiAgICAgICAgcmFpblBvc2l0aW9uc1tyICogNiArIDRdID0gMC4wO1xuICAgICAgICByYWluUG9zaXRpb25zW3IgKiA2ICsgNV0gPSByeiArIDEuNTU7XG4gICAgICAgIHJhaW5TZWVkc1tyICogMiArIDBdID0gc2VlZDtcbiAgICAgICAgcmFpblNlZWRzW3IgKiAyICsgMV0gPSBzZWVkO1xuICAgICAgfVxuICAgICAgY29uc3QgcmFpbkdlbyA9IG5ldyBUSFJFRS5CdWZmZXJHZW9tZXRyeSgpO1xuICAgICAgcmFpbkdlby5zZXRBdHRyaWJ1dGUoJ3Bvc2l0aW9uJywgbmV3IFRIUkVFLkJ1ZmZlckF0dHJpYnV0ZShyYWluUG9zaXRpb25zLCAzKSk7XG4gICAgICByYWluR2VvLnNldEF0dHJpYnV0ZSgnYVNlZWQnLCBuZXcgVEhSRUUuQnVmZmVyQXR0cmlidXRlKHJhaW5TZWVkcywgMSkpO1xuICAgICAgY29uc3QgcmFpbk1hdCA9IG5ldyBUSFJFRS5TaGFkZXJNYXRlcmlhbCh7XG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBkZXB0aFdyaXRlOiBmYWxzZSxcbiAgICAgICAgdW5pZm9ybXM6IHtcbiAgICAgICAgICB1VGltZTogeyB2YWx1ZTogMCB9LFxuICAgICAgICAgIHVPcGFjaXR5OiB7IHZhbHVlOiAwLjYyIH0sXG4gICAgICAgIH0sXG4gICAgICAgIHZlcnRleFNoYWRlcjogYFxuICAgICAgICAgIGF0dHJpYnV0ZSBmbG9hdCBhU2VlZDtcbiAgICAgICAgICB1bmlmb3JtIGZsb2F0IHVUaW1lO1xuICAgICAgICAgIHZhcnlpbmcgZmxvYXQgdkZhZGU7XG4gICAgICAgICAgdm9pZCBtYWluKCkge1xuICAgICAgICAgICAgZmxvYXQgc3BlZWQgPSAxLjY1ICsgZnJhY3QoYVNlZWQgKiA3LjMpICogMC43NTtcbiAgICAgICAgICAgIGZsb2F0IGN5Y2xlID0gZnJhY3QoYVNlZWQgKyB1VGltZSAqIHNwZWVkKTtcbiAgICAgICAgICAgIHZlYzMgcG9zID0gcG9zaXRpb247XG4gICAgICAgICAgICBwb3MueSArPSAoMS4wIC0gY3ljbGUpICogMjQuMDtcbiAgICAgICAgICAgIHBvcy56ICs9IGN5Y2xlICogNC41O1xuICAgICAgICAgICAgdkZhZGUgPSBzbW9vdGhzdGVwKDAuMCwgMC4xMCwgY3ljbGUpICogKDEuMCAtIHNtb290aHN0ZXAoMC44NCwgMS4wLCBjeWNsZSkpO1xuICAgICAgICAgICAgZ2xfUG9zaXRpb24gPSBwcm9qZWN0aW9uTWF0cml4ICogbW9kZWxWaWV3TWF0cml4ICogdmVjNChwb3MsIDEuMCk7XG4gICAgICAgICAgfVxuICAgICAgICBgLFxuICAgICAgICBmcmFnbWVudFNoYWRlcjogYFxuICAgICAgICAgIHVuaWZvcm0gZmxvYXQgdU9wYWNpdHk7XG4gICAgICAgICAgdmFyeWluZyBmbG9hdCB2RmFkZTtcbiAgICAgICAgICB2b2lkIG1haW4oKSB7XG4gICAgICAgICAgICBnbF9GcmFnQ29sb3IgPSB2ZWM0KDAuODIsIDAuOTQsIDEuMCwgdkZhZGUgKiB1T3BhY2l0eSk7XG4gICAgICAgICAgfVxuICAgICAgICBgLFxuICAgICAgfSk7XG4gICAgICBjb25zdCByYWluTGluZXMgPSBuZXcgVEhSRUUuTGluZVNlZ21lbnRzKHJhaW5HZW8sIHJhaW5NYXQpO1xuICAgICAgcmFpbkxpbmVzLmZydXN0dW1DdWxsZWQgPSBmYWxzZTtcbiAgICAgIHJhaW5Hcm91cC5hZGQocmFpbkxpbmVzKTtcbiAgICAgIGdyb3VwLmFkZChyYWluR3JvdXApO1xuXG4gICAgICAvLyBKYWdnZWQgTGlnaHRuaW5nIEJvbHQgcGFpciAoZmxhc2hlcyB2aWEgb3BhY2l0eSwgYWx3YXlzIGF0dGFjaGVkIHNvIHplcm8gc2hhZGVyIHJlY29tcGlsZXMpXG4gICAgICBjb25zdCBib2x0R3JvdXAgPSBuZXcgVEhSRUUuR3JvdXAoKTtcbiAgICAgIGNvbnN0IGJvbHRNYXQgPSBuZXcgVEhSRUUuTGluZUJhc2ljTWF0ZXJpYWwoe1xuICAgICAgICBjb2xvcjogMHhlNmY4ZmYsXG4gICAgICAgIHRyYW5zcGFyZW50OiB0cnVlLFxuICAgICAgICBvcGFjaXR5OiAwLFxuICAgICAgfSk7XG4gICAgICBmb3IgKGxldCBiID0gMDsgYiA8IDI7IGIrKykge1xuICAgICAgICBjb25zdCBieCA9IChiID09PSAwID8gLTAuMjUgOiAwLjI4KSAqIHMucmFkaXVzO1xuICAgICAgICBjb25zdCBieiA9IChiID09PSAwID8gMC4xOCA6IC0wLjIyKSAqIHMucmFkaXVzO1xuICAgICAgICBjb25zdCBwdHMgPSBbXG4gICAgICAgICAgbmV3IFRIUkVFLlZlY3RvcjMoYngsIDI0LCBieiksXG4gICAgICAgICAgbmV3IFRIUkVFLlZlY3RvcjMoYnggKyAyLjQsIDE4LjAsIGJ6IC0gMS4yKSxcbiAgICAgICAgICBuZXcgVEhSRUUuVmVjdG9yMyhieCAtIDEuOCwgMTIuMiwgYnogKyAxLjUpLFxuICAgICAgICAgIG5ldyBUSFJFRS5WZWN0b3IzKGJ4ICsgMi4xLCA2LjQsIGJ6IC0gMC44KSxcbiAgICAgICAgICBuZXcgVEhSRUUuVmVjdG9yMyhieCAtIDAuNSwgMC41LCBieiArIDAuNiksXG4gICAgICAgIF07XG4gICAgICAgIGNvbnN0IGJvbHRHZW8gPSBuZXcgVEhSRUUuQnVmZmVyR2VvbWV0cnkoKS5zZXRGcm9tUG9pbnRzKHB0cyk7XG4gICAgICAgIGJvbHRHcm91cC5hZGQobmV3IFRIUkVFLkxpbmUoYm9sdEdlbywgYm9sdE1hdCkpO1xuICAgICAgfVxuICAgICAgZ3JvdXAuYWRkKGJvbHRHcm91cCk7XG5cbiAgICAgIHRoaXMuc2NlbmUuYWRkKGdyb3VwKTtcbiAgICAgIHRoaXMuc3Rvcm1WaXN1YWxzLnB1c2goe1xuICAgICAgICBncm91cCxcbiAgICAgICAgY2xvdWRHcm91cCxcbiAgICAgICAgdXBwZXJDbG91ZEdyb3VwLFxuICAgICAgICBjbG91ZEJhc2VNYXQsXG4gICAgICAgIGNsb3VkVG9wTWF0LFxuICAgICAgICByaW5nTWF0LFxuICAgICAgICByYWluR3JvdXAsXG4gICAgICAgIHJhaW5NYXQsXG4gICAgICAgIGJvbHRHcm91cCxcbiAgICAgICAgYm9sdE1hdCxcbiAgICAgICAgd2luZEFycm93LFxuICAgICAgfSk7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHNwYXduRXZlbnRWZngoZXY6IFNpbUV2ZW50KTogdm9pZCB7XG4gICAgaWYgKGV2LnR5cGUgPT09ICdjYW5ub24nKSB7XG4gICAgICAvLyBNdXp6bGUgc21va2UgcHVmZnNcbiAgICAgIHRoaXMuYnVyc3RQYXJ0aWNsZXMoZXYueCwgMi40LCBldi56LCA3LCB0aGlzLnNtb2tlR2VvLCB0aGlzLnNtb2tlTWF0LCA1LCAyLjIsIDAuNyk7XG4gICAgICBpZiAoZXYudHggIT09IHVuZGVmaW5lZCAmJiBldi50eiAhPT0gdW5kZWZpbmVkKSB7XG4gICAgICAgIHRoaXMubGF1bmNoQ2Fubm9uYmFsbChldi54LCAyLjIsIGV2LnosIGV2LnR4LCBldi50eik7XG4gICAgICB9XG4gICAgfSBlbHNlIGlmIChldi50eXBlID09PSAnY2Fubm9uX2hpdCcgfHwgZXYudHlwZSA9PT0gJ3NwbGFzaCcpIHtcbiAgICAgIHRoaXMuYnVyc3RQYXJ0aWNsZXMoZXYueCwgMS40LCBldi56LCAxMCwgdGhpcy5zcGFya0dlbywgdGhpcy5zcGxhc2hNYXQsIDguNSwgOS41LCAwLjg1KTtcbiAgICB9IGVsc2UgaWYgKGV2LnR5cGUgPT09ICd0ZXJyaXRvcnlfc2hpZnQnIHx8IGV2LnR5cGUgPT09ICdjb2luJykge1xuICAgICAgLy8gUHVuY2h5IGdvbGRlbiBjb2luIHNwYXJrIGJ1cnN0IVxuICAgICAgdGhpcy5idXJzdFBhcnRpY2xlcyhldi54LCAzLjIsIGV2LnosIDE4LCB0aGlzLnNwYXJrR2VvLCB0aGlzLmdvbGRNYXQsIDExLjUsIDExLjAsIDEuMTUpO1xuICAgIH0gZWxzZSBpZiAoZXYudHlwZSA9PT0gJ3RyYWRlJykge1xuICAgICAgLy8gUGVhY2VmdWwgdHJhZGUgZ29sZGVuIGNvaW4gJiBzaGltbWVyIGJ1cnN0XG4gICAgICB0aGlzLmJ1cnN0UGFydGljbGVzKGV2LngsIDIuOCwgZXYueiwgMTYsIHRoaXMuc3BhcmtHZW8sIHRoaXMuZ29sZE1hdCwgOS41LCA5LjUsIDEuMDUpO1xuICAgICAgdGhpcy5idXJzdFBhcnRpY2xlcyhldi54LCAzLjIsIGV2LnosIDYsIHRoaXMuc3BhcmtHZW8sIHRoaXMubXlzdGljTWF0LCA3LjAsIDYuNSwgMC45KTtcbiAgICB9IGVsc2UgaWYgKGV2LnR5cGUgPT09ICd0cmVhc3VyZV9kaXNjb3ZlcicpIHtcbiAgICAgIC8vIE15c3RlcmlvdXMgY3lhbi1nb2xkIHNoaW1tZXIgYnVyc3Qgb24gZGlzY292ZXJ5XG4gICAgICB0aGlzLmJ1cnN0UGFydGljbGVzKGV2LngsIDMuOCwgZXYueiwgMTQsIHRoaXMuc3BhcmtHZW8sIHRoaXMubXlzdGljTWF0LCA5LjUsIDYuNSwgMS4yNSk7XG4gICAgfSBlbHNlIGlmIChldi50eXBlID09PSAndHJlYXN1cmVfY2xhaW0nKSB7XG4gICAgICAvLyBHcmFuZCBnb2xkZW4gY29pbiAmIGFydGlmYWN0IHNwYXJrIGZvdW50YWluIVxuICAgICAgdGhpcy5idXJzdFBhcnRpY2xlcyhldi54LCAzLjQsIGV2LnosIDM0LCB0aGlzLnNwYXJrR2VvLCB0aGlzLmdvbGRNYXQsIDE0LjUsIDEwLjUsIDEuNDUpO1xuICAgICAgdGhpcy5idXJzdFBhcnRpY2xlcyhldi54LCA0LjAsIGV2LnosIDEyLCB0aGlzLnNwYXJrR2VvLCB0aGlzLm15c3RpY01hdCwgMTEuMCwgNy4wLCAxLjMpO1xuICAgIH0gZWxzZSBpZiAoZXYudHlwZSA9PT0gJ2NhcHR1cmUnKSB7XG4gICAgICB0aGlzLmJ1cnN0UGFydGljbGVzKGV2LngsIDMuMiwgZXYueiwgMjYsIHRoaXMuc3BhcmtHZW8sIHRoaXMuZ29sZE1hdCwgMTIuNSwgMTAuMCwgMS4zNSk7XG4gICAgICB0aGlzLmJ1cnN0UGFydGljbGVzKGV2LngsIDMuNiwgZXYueiwgMTIsIHRoaXMuc3BhcmtHZW8sIHRoaXMubXlzdGljTWF0LCA5LjUsIDcuNSwgMS4xNSk7XG4gICAgfSBlbHNlIGlmIChldi50eXBlID09PSAncmVwYWlyJykge1xuICAgICAgdGhpcy5idXJzdFBhcnRpY2xlcyhldi54LCAyLjIsIGV2LnosIDYsIHRoaXMuc3BhcmtHZW8sIHRoaXMud29vZE1hdCwgNS41LCA4LjAsIDAuNjUpO1xuICAgIH0gZWxzZSBpZiAoZXYudHlwZSA9PT0gJ21vbnN0ZXInKSB7XG4gICAgICB0aGlzLmJ1cnN0UGFydGljbGVzKGV2LngsIDIuMCwgZXYueiwgMTIsIHRoaXMuc3BhcmtHZW8sIHRoaXMuc3BsYXNoTWF0LCAxMC4wLCA5LjAsIDAuOSk7XG4gICAgfVxuICB9XG5cbiAgcHJpdmF0ZSBsYXVuY2hDYW5ub25iYWxsKHg6IG51bWJlciwgeTogbnVtYmVyLCB6OiBudW1iZXIsIHR4OiBudW1iZXIsIHR6OiBudW1iZXIpOiB2b2lkIHtcbiAgICBjb25zdCBzbG90ID0gdGhpcy5jYW5ub25iYWxscy5maW5kKChiKSA9PiBiLmxpZmUgPD0gMCk7XG4gICAgaWYgKCFzbG90KSByZXR1cm47XG4gICAgY29uc3QgZGlzdCA9IE1hdGguaHlwb3QodHggLSB4LCB0eiAtIHopO1xuICAgIGNvbnN0IGZsaWdodCA9IE1hdGgubWF4KDAuMTYsIE1hdGgubWluKDAuMzUsIGRpc3QgLyA5NSkpO1xuICAgIHNsb3QueCA9IHg7XG4gICAgc2xvdC55ID0geTtcbiAgICBzbG90LnogPSB6O1xuICAgIHNsb3QudnggPSAodHggLSB4KSAvIGZsaWdodDtcbiAgICBzbG90LnZ6ID0gKHR6IC0geikgLyBmbGlnaHQ7XG4gICAgc2xvdC52eSA9IDEyICogZmxpZ2h0O1xuICAgIHNsb3QubGlmZSA9IGZsaWdodDtcbiAgICBzbG90Lm1lc2gucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgIHNsb3QubWVzaC52aXNpYmxlID0gdHJ1ZTtcbiAgfVxuXG4gIHByaXZhdGUgYnVyc3RQYXJ0aWNsZXMoXG4gICAgeDogbnVtYmVyLFxuICAgIHk6IG51bWJlcixcbiAgICB6OiBudW1iZXIsXG4gICAgY291bnQ6IG51bWJlcixcbiAgICBnZW86IFRIUkVFLkJ1ZmZlckdlb21ldHJ5LFxuICAgIG1hdDogVEhSRUUuTWF0ZXJpYWwsXG4gICAgc3BlZWQ6IG51bWJlcixcbiAgICBncmF2aXR5OiBudW1iZXIsXG4gICAgbGlmZTogbnVtYmVyLFxuICApOiB2b2lkIHtcbiAgICBsZXQgc3Bhd25lZCA9IDA7XG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucGFydGljbGVzKSB7XG4gICAgICBpZiAocC5saWZlID4gMCkgY29udGludWU7XG4gICAgICBjb25zdCBhbmcgPSBNYXRoLnJhbmRvbSgpICogTWF0aC5QSSAqIDI7XG4gICAgICBjb25zdCBzcGQgPSBzcGVlZCAqICgwLjQ1ICsgTWF0aC5yYW5kb20oKSAqIDAuNyk7XG4gICAgICBwLm1lc2guZ2VvbWV0cnkgPSBnZW87XG4gICAgICBwLm1lc2gubWF0ZXJpYWwgPSBtYXQ7XG4gICAgICBwLm1lc2gucG9zaXRpb24uc2V0KHgsIHksIHopO1xuICAgICAgcC52eCA9IE1hdGguY29zKGFuZykgKiBzcGQ7XG4gICAgICBwLnZ6ID0gTWF0aC5zaW4oYW5nKSAqIHNwZDtcbiAgICAgIHAudnkgPSBzcGVlZCAqICgwLjQ1ICsgTWF0aC5yYW5kb20oKSAqIDAuNTUpO1xuICAgICAgcC5saWZlID0gbGlmZSAqICgwLjcgKyBNYXRoLnJhbmRvbSgpICogMC41KTtcbiAgICAgIHAubWF4TGlmZSA9IHAubGlmZTtcbiAgICAgIHAuZ3Jhdml0eSA9IGdyYXZpdHk7XG4gICAgICBwLnNjYWxlMCA9IDAuNzUgKyBNYXRoLnJhbmRvbSgpICogMC42O1xuICAgICAgcC5tZXNoLnNjYWxlLnNldFNjYWxhcihwLnNjYWxlMCk7XG4gICAgICBwLm1lc2gudmlzaWJsZSA9IHRydWU7XG4gICAgICBzcGF3bmVkKys7XG4gICAgICBpZiAoc3Bhd25lZCA+PSBjb3VudCkgYnJlYWs7XG4gICAgfVxuICB9XG5cbiAgcHVibGljIHN5bmNBbmRVcGRhdGUoc2ltOiBHYW1lU2ltdWxhdGlvbiwgZHQ6IG51bWJlcik6IHZvaWQge1xuICAgIHRoaXMuZWxhcHNlZCArPSBkdDtcbiAgICB0aGlzLm9jZWFuTWF0LnVuaWZvcm1zLnVUaW1lLnZhbHVlID0gdGhpcy5lbGFwc2VkO1xuICAgIHRoaXMub2NlYW5NYXQudW5pZm9ybXMudVN3ZWxsSW50ZW5zaXR5LnZhbHVlID0gc2ltLnN3ZWxsSW50ZW5zaXR5O1xuICAgICh0aGlzLm9jZWFuTWF0LnVuaWZvcm1zLnVTd2VsbERpci52YWx1ZSBhcyBUSFJFRS5WZWN0b3IyKS5zZXQoXG4gICAgICBNYXRoLmNvcyhzaW0uc3dlbGxBbmdsZSksXG4gICAgICBNYXRoLnNpbihzaW0uc3dlbGxBbmdsZSksXG4gICAgKTtcblxuICAgIGNvbnN0IHN0b3JtVW5pZm9ybXMgPSB0aGlzLm9jZWFuTWF0LnVuaWZvcm1zLnVTdG9ybXMudmFsdWUgYXMgVEhSRUUuVmVjdG9yNFtdO1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgTUFYX1NUT1JNUzsgaSsrKSB7XG4gICAgICBjb25zdCBzID0gc2ltLnN0b3Jtc1tpXTtcbiAgICAgIGlmIChzKSB7XG4gICAgICAgIHN0b3JtVW5pZm9ybXNbaV0uc2V0KHMueCwgcy56LCBzLnJhZGl1cywgcy5pbnRlbnNpdHkpO1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgc3Rvcm1Vbmlmb3Jtc1tpXS5zZXQoMCwgMCwgMSwgMCk7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gU3luYyBEeW5hbWljIFN0b3JtIFpvbmUgM0QgdmlzdWFsc1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5zdG9ybVZpc3VhbHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHZpcyA9IHRoaXMuc3Rvcm1WaXN1YWxzW2ldO1xuICAgICAgY29uc3QgcyA9IHNpbS5zdG9ybXNbaV07XG4gICAgICBpZiAoIXMpIHtcbiAgICAgICAgdmlzLmdyb3VwLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICB2aXMuZ3JvdXAudmlzaWJsZSA9IHRydWU7XG4gICAgICB2aXMuZ3JvdXAucG9zaXRpb24uc2V0KHMueCwgMCwgcy56KTtcbiAgICAgIHZpcy5jbG91ZEdyb3VwLnJvdGF0aW9uLnkgPSB0aGlzLmVsYXBzZWQgKiAoMC4yMCArIGkgKiAwLjAzKTtcbiAgICAgIHZpcy5jbG91ZEdyb3VwLnBvc2l0aW9uLnkgPSBNYXRoLnNpbih0aGlzLmVsYXBzZWQgKiAwLjkgKyBpKSAqIDAuNztcbiAgICAgIHZpcy51cHBlckNsb3VkR3JvdXAucm90YXRpb24ueSA9IC10aGlzLmVsYXBzZWQgKiAoMC4xNCArIGkgKiAwLjAyNSk7XG4gICAgICB2aXMudXBwZXJDbG91ZEdyb3VwLnBvc2l0aW9uLnkgPSBNYXRoLmNvcyh0aGlzLmVsYXBzZWQgKiAwLjc1ICsgaSAqIDEuNCkgKiAwLjk7XG4gICAgICB2aXMucmluZ01hdC51bmlmb3Jtcy51VGltZS52YWx1ZSA9IHRoaXMuZWxhcHNlZCArIGkgKiAxLjM7XG4gICAgICB2aXMucmluZ01hdC51bmlmb3Jtcy51SW50ZW5zaXR5LnZhbHVlID0gcy5pbnRlbnNpdHk7XG4gICAgICB2aXMucmluZ01hdC51bmlmb3Jtcy51Rmxhc2gudmFsdWUgPSBzLmxpZ2h0bmluZ0ZsYXNoO1xuICAgICAgY29uc3Qgd2luZFJvdCA9IE1hdGguYXRhbjIoTWF0aC5jb3Mocy53aW5kQW5nbGUpLCBNYXRoLnNpbihzLndpbmRBbmdsZSkpO1xuICAgICAgdmlzLnJhaW5Hcm91cC5yb3RhdGlvbi55ID0gd2luZFJvdDtcbiAgICAgIHZpcy5yYWluTWF0LnVuaWZvcm1zLnVUaW1lLnZhbHVlID0gdGhpcy5lbGFwc2VkICsgaSAqIDAuNztcbiAgICAgIHZpcy5yYWluTWF0LnVuaWZvcm1zLnVPcGFjaXR5LnZhbHVlID0gMC41MCArIHMuaW50ZW5zaXR5ICogMC4yODtcbiAgICAgIHZpcy5jbG91ZEJhc2VNYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjE0ICsgcy5saWdodG5pbmdGbGFzaCAqIDEuNTU7XG4gICAgICB2aXMuY2xvdWRUb3BNYXQuZW1pc3NpdmVJbnRlbnNpdHkgPSAwLjE2ICsgcy5saWdodG5pbmdGbGFzaCAqIDEuOTU7XG4gICAgICB2aXMuYm9sdE1hdC5vcGFjaXR5ID0gcy5saWdodG5pbmdGbGFzaCA+IDAuMTUgPyBNYXRoLm1pbigxLCBzLmxpZ2h0bmluZ0ZsYXNoICogMS4zNSkgOiAwO1xuICAgICAgdmlzLmJvbHRHcm91cC5yb3RhdGlvbi55ID0gTWF0aC5mbG9vcih0aGlzLmVsYXBzZWQgKiAyLjUgKyBpICogMykgKiAxLjM3O1xuICAgICAgdmlzLndpbmRBcnJvdy5yb3RhdGlvbi55ID0gd2luZFJvdDtcbiAgICB9XG5cbiAgICAvLyBTeW5jIHBsYXllciBzaGlwcyB3aXRoIHJlYWxpc3RpYyB3YXZlIGhlYXZlLCBwaXRjaCwgcm9sbCwgYW5kIHNpbmtpbmcgYW5pbWF0aW9uXG4gICAgdGhpcy5zaGlwUm9vdHNbMF0udmlzaWJsZSA9IHRydWU7XG4gICAgdGhpcy5zaGlwUm9vdHNbMV0udmlzaWJsZSA9IHNpbS5wbGF5ZXJDb3VudCA9PT0gMjtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNpbS5wbGF5ZXJDb3VudDsgaSsrKSB7XG4gICAgICBjb25zdCBwID0gc2ltLnBsYXllcnNbaSBhcyAwIHwgMV07XG4gICAgICBjb25zdCByb290ID0gdGhpcy5zaGlwUm9vdHNbaV07XG4gICAgICBjb25zdCBjYWxtQm9iID0gTWF0aC5zaW4odGhpcy5lbGFwc2VkICogMi42ICsgaSAqIDEuOSkgKiAwLjE4O1xuICAgICAgcm9vdC5yb3RhdGlvbi5vcmRlciA9ICdZWFonO1xuICAgICAgaWYgKHAuc2lua2luZykge1xuICAgICAgICBjb25zdCB0ID0gTWF0aC5taW4oMSwgcC5zaW5raW5nLmVsYXBzZWQgLyBwLnNpbmtpbmcuZHVyYXRpb24pO1xuICAgICAgICBjb25zdCBlYXNlSW4gPSB0ICogdDtcbiAgICAgICAgcm9vdC5wb3NpdGlvbi5zZXQocC54LCBjYWxtQm9iIC0gZWFzZUluICogNS42LCBwLnopO1xuICAgICAgICByb290LnJvdGF0aW9uLnkgPSBwLnlhdyArIHAuc2lua2luZy5yb2xsRGlyICogZWFzZUluICogMC4zNTtcbiAgICAgICAgcm9vdC5yb3RhdGlvbi56ID0gcC5zaW5raW5nLnJvbGxEaXIgKiBlYXNlSW4gKiAxLjI4O1xuICAgICAgICByb290LnJvdGF0aW9uLnggPSBlYXNlSW4gKiAwLjQ4O1xuICAgICAgfSBlbHNlIHtcbiAgICAgICAgcm9vdC5wb3NpdGlvbi5zZXQocC54LCBjYWxtQm9iICsgcC53YXZlSGVhdmUsIHAueik7XG4gICAgICAgIHJvb3Qucm90YXRpb24ueSA9IHAueWF3O1xuICAgICAgICByb290LnJvdGF0aW9uLnogPSBwLndhdmVSb2xsICsgTWF0aC5zaW4odGhpcy5lbGFwc2VkICogMi4xICsgaSkgKiAwLjA0O1xuICAgICAgICByb290LnJvdGF0aW9uLnggPSBNYXRoLm1pbigwLjEyLCBwLnNwZWVkICogMC4wMDMyKSArIHAud2F2ZVBpdGNoO1xuICAgICAgfVxuICAgIH1cblxuICAgIC8vIFN5bmMgU2lua2luZyBTaGlwcyAoZGVmZWF0ZWQgQUkgc2hpcHMgJiBkaXNtaXNzZWQgZXNjb3J0cyB0aWx0aW5nIGFuZCBkZXNjZW5kaW5nIGJlbmVhdGggdGhlIHdhdmVzKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5zaW5raW5nU2hpcFZpc3VhbHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHZpcyA9IHRoaXMuc2lua2luZ1NoaXBWaXN1YWxzW2ldO1xuICAgICAgY29uc3QgcyA9IHNpbS5zaW5raW5nU2hpcHNbaV07XG4gICAgICBpZiAoIXMpIHtcbiAgICAgICAgdmlzLnJvb3QudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIHZpcy5yb290LnZpc2libGUgPSB0cnVlO1xuICAgICAgaWYgKHZpcy5sYXN0T3duZXIgIT09IHMub3duZXJJZCkge1xuICAgICAgICB2aXMubGFzdE93bmVyID0gcy5vd25lcklkO1xuICAgICAgICBjb25zdCBoZXggPSBnZXRPd25lckNvbG9ySGV4KHMub3duZXJJZCk7XG4gICAgICAgIHZpcy5mbGFnTWF0LmNvbG9yLnNldEhleChoZXgpO1xuICAgICAgICB2aXMuZmxhZ01hdC5lbWlzc2l2ZS5zZXRIZXgoaGV4KTtcbiAgICAgIH1cbiAgICAgIGNvbnN0IHQgPSBNYXRoLm1pbigxLCBzLmVsYXBzZWQgLyBzLmR1cmF0aW9uKTtcbiAgICAgIGNvbnN0IGVhc2VJbiA9IHQgKiB0O1xuICAgICAgdmlzLnJvb3Quc2NhbGUuc2V0U2NhbGFyKHMuc2NhbGUpO1xuICAgICAgdmlzLnJvb3QucG9zaXRpb24uc2V0KHMueCwgLWVhc2VJbiAqIDUuNiwgcy56KTtcbiAgICAgIHZpcy5yb290LnJvdGF0aW9uLm9yZGVyID0gJ1lYWic7XG4gICAgICB2aXMucm9vdC5yb3RhdGlvbi55ID0gcy55YXcgKyBzLnJvbGxEaXIgKiBlYXNlSW4gKiAwLjM1O1xuICAgICAgdmlzLnJvb3Qucm90YXRpb24ueiA9IHMucm9sbERpciAqIGVhc2VJbiAqIDEuMjg7XG4gICAgICB2aXMucm9vdC5yb3RhdGlvbi54ID0gZWFzZUluICogMC40ODtcbiAgICB9XG5cbiAgICAvLyBTeW5jIENhcHR1cmVkIEVzY29ydCBGbGVldCBTaGlwcyAoc3VwcG9ydHMgYm90aCBQbGF5ZXIgYW5kIEFJIENhcHRhaW4gb3duZXJzKVxuICAgIGNvbnN0IGFjdGl2ZUVzY29ydHMgPSBzaW0uZXNjb3J0cy5maWx0ZXIoKGUpID0+IGUuaHAgPiAwKTtcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuZXNjb3J0VmlzdWFscy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgdmlzID0gdGhpcy5lc2NvcnRWaXN1YWxzW2ldO1xuICAgICAgY29uc3QgZXNjID0gYWN0aXZlRXNjb3J0c1tpXTtcbiAgICAgIGlmICghZXNjKSB7XG4gICAgICAgIHZpcy5yb290LnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICB2aXMucm9vdC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIGlmICh2aXMubGFzdE93bmVyICE9PSBlc2Mub3duZXJJZCkge1xuICAgICAgICB2aXMubGFzdE93bmVyID0gZXNjLm93bmVySWQ7XG4gICAgICAgIGNvbnN0IGhleCA9IGdldE93bmVyQ29sb3JIZXgoZXNjLm93bmVySWQpO1xuICAgICAgICB2aXMuZmxhZ01hdC5jb2xvci5zZXRIZXgoaGV4KTtcbiAgICAgICAgdmlzLmZsYWdNYXQuZW1pc3NpdmUuc2V0SGV4KGhleCk7XG4gICAgICAgIHZpcy5yaW5nTWF0LmNvbG9yLnNldEhleChoZXgpO1xuICAgICAgfVxuICAgICAgY29uc3QgY2FsbUJvYiA9IE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDIuNSArIGVzYy5pZCAqIDEuNSkgKiAwLjE2O1xuICAgICAgdmlzLnJvb3QucG9zaXRpb24uc2V0KGVzYy54LCBjYWxtQm9iICsgZXNjLndhdmVIZWF2ZSwgZXNjLnopO1xuICAgICAgdmlzLnJvb3Qucm90YXRpb24ub3JkZXIgPSAnWVhaJztcbiAgICAgIHZpcy5yb290LnJvdGF0aW9uLnkgPSBlc2MueWF3O1xuICAgICAgdmlzLnJvb3Qucm90YXRpb24ueiA9IGVzYy53YXZlUm9sbCArIE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDIuMCArIGVzYy5pZCkgKiAwLjA0O1xuICAgICAgdmlzLnJvb3Qucm90YXRpb24ueCA9IE1hdGgubWluKDAuMSwgZXNjLnNwZWVkICogMC4wMDMyKSArIGVzYy53YXZlUGl0Y2g7XG4gICAgfVxuXG4gICAgLy8gU3luYyBUYXJnZXQgTG9jay1PbiBSZXRpY2xlcyAmIEZvY3VzIExpbmVzXG4gICAgZm9yIChsZXQgaSA9IDA7IGkgPCB0aGlzLmxvY2tSZXRpY2xlcy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgcmV0ID0gdGhpcy5sb2NrUmV0aWNsZXNbaV07XG4gICAgICBpZiAoc2ltLnNjcmVlbiAhPT0gJ3BsYXlpbmcnIHx8IGkgPj0gc2ltLnBsYXllckNvdW50KSB7XG4gICAgICAgIHJldC5ncm91cC52aXNpYmxlID0gZmFsc2U7XG4gICAgICAgIHJldC5saW5lLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICBjb25zdCBwID0gc2ltLnBsYXllcnNbaSBhcyAwIHwgMV07XG4gICAgICBjb25zdCBpbmZvID0gc2ltLmdldExvY2tlZFRhcmdldEluZm8ocCk7XG4gICAgICBpZiAoIWluZm8pIHtcbiAgICAgICAgcmV0Lmdyb3VwLnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgcmV0LmxpbmUudmlzaWJsZSA9IGZhbHNlO1xuICAgICAgICBjb250aW51ZTtcbiAgICAgIH1cbiAgICAgIHJldC5ncm91cC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIHJldC5ncm91cC5wb3NpdGlvbi5zZXQoaW5mby54LCAwLCBpbmZvLnopO1xuICAgICAgcmV0LnJpbmcucm90YXRpb24ueSA9IHRoaXMuZWxhcHNlZCAqIDEuODtcbiAgICAgIGNvbnN0IHB1bHNlID0gMSArIE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDYuMCkgKiAwLjA4O1xuICAgICAgcmV0LnJpbmcuc2NhbGUuc2V0U2NhbGFyKHB1bHNlKTtcblxuICAgICAgcmV0LmxpbmUudmlzaWJsZSA9IHRydWU7XG4gICAgICByZXQubGluZVBvc2l0aW9uc1swXSA9IHAueDtcbiAgICAgIHJldC5saW5lUG9zaXRpb25zWzFdID0gMS40O1xuICAgICAgcmV0LmxpbmVQb3NpdGlvbnNbMl0gPSBwLno7XG4gICAgICByZXQubGluZVBvc2l0aW9uc1szXSA9IGluZm8ueDtcbiAgICAgIHJldC5saW5lUG9zaXRpb25zWzRdID0gMS40O1xuICAgICAgcmV0LmxpbmVQb3NpdGlvbnNbNV0gPSBpbmZvLno7XG4gICAgICAocmV0LmxpbmUuZ2VvbWV0cnkuYXR0cmlidXRlcy5wb3NpdGlvbiBhcyBUSFJFRS5CdWZmZXJBdHRyaWJ1dGUpLm5lZWRzVXBkYXRlID0gdHJ1ZTtcbiAgICB9XG5cbiAgICAvLyBTeW5jIEFJIFJpdmFsIENhcHRhaW4gU2hpcHNcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHRoaXMuYWlTaGlwUm9vdHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHJvb3QgPSB0aGlzLmFpU2hpcFJvb3RzW2ldO1xuICAgICAgY29uc3QgYWkgPSBzaW0uYWlDYXB0YWluc1tpXTtcbiAgICAgIGlmICghYWkgfHwgYWkucmVzcGF3blRpbWVyID4gMCkge1xuICAgICAgICByb290LnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICByb290LnZpc2libGUgPSB0cnVlO1xuICAgICAgY29uc3QgY2FsbUJvYiA9IE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDIuNCArIGkgKiAxLjIpICogMC4xNztcbiAgICAgIHJvb3QucG9zaXRpb24uc2V0KGFpLngsIGNhbG1Cb2IgKyBhaS53YXZlSGVhdmUsIGFpLnopO1xuICAgICAgcm9vdC5yb3RhdGlvbi5vcmRlciA9ICdZWFonO1xuICAgICAgcm9vdC5yb3RhdGlvbi55ID0gYWkueWF3O1xuICAgICAgcm9vdC5yb3RhdGlvbi56ID0gYWkud2F2ZVJvbGwgKyBNYXRoLnNpbih0aGlzLmVsYXBzZWQgKiAyLjAgKyBpKSAqIDAuMDQ7XG4gICAgICByb290LnJvdGF0aW9uLnggPSBNYXRoLm1pbigwLjEsIGFpLnNwZWVkICogMC4wMDMpICsgYWkud2F2ZVBpdGNoO1xuICAgIH1cblxuICAgIC8vIFN5bmMgcm9hbWluZyBNZXJjaGFudCBTaGlwcyB3aXRoIHdhdmUgcm9ja2luZ1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc2ltLm1lcmNoYW50cy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgbXMgPSBzaW0ubWVyY2hhbnRzW2ldO1xuICAgICAgY29uc3Qgcm9vdCA9IHRoaXMubWVyY2hhbnRSb290c1tpXTtcbiAgICAgIGlmICghcm9vdCkgY29udGludWU7XG4gICAgICBjb25zdCBjYWxtQm9iID0gTWF0aC5zaW4odGhpcy5lbGFwc2VkICogMi4zICsgaSAqIDEuNCkgKiAwLjE2O1xuICAgICAgcm9vdC5wb3NpdGlvbi5zZXQobXMueCwgY2FsbUJvYiArIG1zLndhdmVIZWF2ZSwgbXMueik7XG4gICAgICByb290LnJvdGF0aW9uLm9yZGVyID0gJ1lYWic7XG4gICAgICByb290LnJvdGF0aW9uLnkgPSBtcy55YXc7XG4gICAgICByb290LnJvdGF0aW9uLnogPSBtcy53YXZlUm9sbCArIE1hdGguc2luKHRoaXMuZWxhcHNlZCAqIDEuOSArIGkpICogMC4wMzU7XG4gICAgICByb290LnJvdGF0aW9uLnggPSAobXMuZHdlbGxUaW1lciA+IDAgPyAwIDogMC4wMzUpICsgbXMud2F2ZVBpdGNoO1xuICAgIH1cblxuICAgIC8vIFN5bmMgaXNsYW5kc1xuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgc2ltLmlzbGFuZHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IGlzbCA9IHNpbS5pc2xhbmRzW2ldO1xuICAgICAgY29uc3QgdmlzID0gdGhpcy5pc2xhbmRWaXN1YWxzW2ldO1xuICAgICAgaWYgKCF2aXMpIGNvbnRpbnVlO1xuICAgICAgaWYgKHZpcy5sYXN0T3duZXIgIT09IGlzbC5vd25lcikge1xuICAgICAgICB2aXMubGFzdE93bmVyID0gaXNsLm93bmVyO1xuICAgICAgICBjb25zdCBoZXggPSBnZXRPd25lckNvbG9ySGV4KGlzbC5vd25lcik7XG4gICAgICAgIHZpcy5mbGFnTWF0LmNvbG9yLnNldEhleChoZXgpO1xuICAgICAgICB2aXMuZmxhZ01hdC5lbWlzc2l2ZS5zZXRIZXgoaGV4KTtcbiAgICAgICAgdmlzLmRvY2tSaW5nTWF0LmNvbG9yLnNldEhleChoZXgpO1xuICAgICAgfVxuICAgICAgLy8gUHVsc2UgZG9jayByaW5nIGlmIHVuZGVyIHJhaWRcbiAgICAgIGlmIChpc2wudW5kZXJSYWlkQnkgIT09IG51bGwpIHtcbiAgICAgICAgdmlzLmRvY2tSaW5nTWF0Lm9wYWNpdHkgPSAwLjQ1ICsgMC41ICogTWF0aC5hYnMoTWF0aC5zaW4odGhpcy5lbGFwc2VkICogOC4wKSk7XG4gICAgICB9IGVsc2Uge1xuICAgICAgICB2aXMuZG9ja1JpbmdNYXQub3BhY2l0eSA9IDAuNjg7XG4gICAgICB9XG4gICAgICBjb25zdCBoYXNMb290ID0gaXNsLnN0b3JlZEZvb2QgKyBpc2wuc3RvcmVkRHJpbmtzICsgaXNsLnN0b3JlZFN1cHBsaWVzID49IDE4IHx8IGlzbC5kcm9wcGVkV2VhcG9ucyA+IDA7XG4gICAgICB2aXMuY3JhdGVHbG93LnZpc2libGUgPSBoYXNMb290O1xuICAgICAgaWYgKGhhc0xvb3QpIHtcbiAgICAgICAgdmlzLmNyYXRlR2xvdy5yb3RhdGlvbi55ID0gdGhpcy5lbGFwc2VkICogMi4yO1xuICAgICAgICB2aXMuY3JhdGVHbG93LnBvc2l0aW9uLnkgPSAyLjQgKyBNYXRoLnNpbih0aGlzLmVsYXBzZWQgKiAzLjUgKyBpKSAqIDAuMzU7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gU3luYyBIaWRkZW4gVHJlYXN1cmUgSXNsYW5kcyAocG9zaXRpb24gb24gcmVzdGFydCwgbWlzdC9zaGltbWVyIHNoYWRlcnMsIGxvb3RlZCBjaGVzdCBzdGF0ZSlcbiAgICBmb3IgKGxldCBpID0gMDsgaSA8IHNpbS50cmVhc3VyZUlzbGFuZHMubGVuZ3RoOyBpKyspIHtcbiAgICAgIGNvbnN0IHRpID0gc2ltLnRyZWFzdXJlSXNsYW5kc1tpXTtcbiAgICAgIGNvbnN0IHZpcyA9IHRoaXMudHJlYXN1cmVWaXN1YWxzW2ldO1xuICAgICAgaWYgKCF2aXMpIGNvbnRpbnVlO1xuICAgICAgdmlzLmdyb3VwLnBvc2l0aW9uLnNldCh0aS54LCAwLCB0aS56KTtcbiAgICAgIHZpcy5zaG9yZUdyb3VwLnJvdGF0aW9uLnkgPSBNYXRoLmF0YW4yKC1NYXRoLmNvcyh0aS5kb2NrQW5nbGUpLCAtTWF0aC5zaW4odGkuZG9ja0FuZ2xlKSk7XG4gICAgICB2aXMubWlzdE1hdC51bmlmb3Jtcy51VGltZS52YWx1ZSA9IHRoaXMuZWxhcHNlZCArIGkgKiAxLjc7XG4gICAgICB2aXMuYmVhbU1hdC51bmlmb3Jtcy51VGltZS52YWx1ZSA9IHRoaXMuZWxhcHNlZCArIGkgKiAyLjE7XG5cbiAgICAgIGNvbnN0IHRhcmdldE9wZW4gPSB0aS5sb290ZWQgPyAxIDogMDtcbiAgICAgIHZpcy5saWRPcGVuQW10ICs9ICh0YXJnZXRPcGVuIC0gdmlzLmxpZE9wZW5BbXQpICogTWF0aC5taW4oMSwgZHQgKiA1LjApO1xuICAgICAgdmlzLmxpZFBpdm90LnJvdGF0aW9uLnggPSB2aXMubGlkT3BlbkFtdCAqIDEuMTU7XG5cbiAgICAgIGlmICh0aS5sb290ZWQpIHtcbiAgICAgICAgdmlzLmJlYW1NYXQudW5pZm9ybXMudUludGVuc2l0eS52YWx1ZSA9IE1hdGgubWF4KDAsIHZpcy5iZWFtTWF0LnVuaWZvcm1zLnVJbnRlbnNpdHkudmFsdWUgLSBkdCAqIDEuOCk7XG4gICAgICAgIHZpcy5taXN0TWF0LnVuaWZvcm1zLnVPcGFjaXR5LnZhbHVlID0gMC4xNDtcbiAgICAgICAgdmlzLmNoZXN0R2xvd01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDAuMDg7XG4gICAgICAgIHZpcy5jaGVzdEdsb3dNYXQuY29sb3Iuc2V0SGV4KDB4NmQ2ODVlKTtcbiAgICAgICAgdmlzLmRvY2tSaW5nTWF0LmNvbG9yLnNldEhleCgweDZjNzU3ZCk7XG4gICAgICAgIHZpcy5kb2NrUmluZ01hdC5vcGFjaXR5ID0gMC4zMjtcbiAgICAgICAgdmlzLmZsb2F0aW5nR2VtLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH0gZWxzZSB7XG4gICAgICAgIGNvbnN0IHB1bHNlID0gMC41ICsgMC41ICogTWF0aC5zaW4odGhpcy5lbGFwc2VkICogMy44ICsgaSk7XG4gICAgICAgIHZpcy5iZWFtTWF0LnVuaWZvcm1zLnVJbnRlbnNpdHkudmFsdWUgPSAwLjggKyBwdWxzZSAqIDAuMzU7XG4gICAgICAgIHZpcy5taXN0TWF0LnVuaWZvcm1zLnVPcGFjaXR5LnZhbHVlID0gMC40MjtcbiAgICAgICAgdmlzLmNoZXN0R2xvd01hdC5lbWlzc2l2ZUludGVuc2l0eSA9IDEuNDUgKyBwdWxzZSAqIDAuNztcbiAgICAgICAgdmlzLmNoZXN0R2xvd01hdC5jb2xvci5zZXRIZXgoMHhmZmUwNjYpO1xuICAgICAgICB2aXMuZG9ja1JpbmdNYXQuY29sb3Iuc2V0SGV4KDB4ZmZkNTRmKTtcbiAgICAgICAgdmlzLmRvY2tSaW5nTWF0Lm9wYWNpdHkgPSAwLjU1ICsgcHVsc2UgKiAwLjM1O1xuICAgICAgICB2aXMuZmxvYXRpbmdHZW0udmlzaWJsZSA9IHRydWU7XG4gICAgICAgIHZpcy5mbG9hdGluZ0dlbS5yb3RhdGlvbi55ID0gdGhpcy5lbGFwc2VkICogMi40ICsgaTtcbiAgICAgICAgdmlzLmZsb2F0aW5nR2VtLnBvc2l0aW9uLnkgPSA1LjQgKyBNYXRoLnNpbih0aGlzLmVsYXBzZWQgKiAzLjAgKyBpKSAqIDAuNDI7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gU3luYyBhcnRpY3VsYXRlZCBzZWEgbW9uc3RlcnMgKHdyaXRoaW5nIHRlbnRhY2xlcywgbHVuZ2luZyBoZWFkLCBjaHVybmluZyB3YXRlciB3YWtlKVxuICAgIGZvciAobGV0IGkgPSAwOyBpIDwgdGhpcy5tb25zdGVyVmlzdWFscy5sZW5ndGg7IGkrKykge1xuICAgICAgY29uc3QgdmlzID0gdGhpcy5tb25zdGVyVmlzdWFsc1tpXTtcbiAgICAgIGNvbnN0IG0gPSBzaW0ubW9uc3RlcnNbaV07XG4gICAgICBpZiAoIW0gfHwgbS5ocCA8PSAwKSB7XG4gICAgICAgIHZpcy5yb290LnZpc2libGUgPSBmYWxzZTtcbiAgICAgICAgY29udGludWU7XG4gICAgICB9XG4gICAgICB2aXMucm9vdC52aXNpYmxlID0gdHJ1ZTtcbiAgICAgIGNvbnN0IHN1cmdlID0gTWF0aC5zaW4obS5ib2JQaGFzZSkgKiAwLjQ4O1xuICAgICAgdmlzLnJvb3QucG9zaXRpb24uc2V0KG0ueCwgLTAuNDUgKyBzdXJnZSwgbS56KTtcbiAgICAgIHZpcy5yb290LnJvdGF0aW9uLnkgPSBtLnlhdztcblxuICAgICAgY29uc3QgdGhyYXNoID0gbS5hdHRhY2tDb29sZG93biA+IDEuMyA/IDEuODUgOiAxLjA7XG4gICAgICB2aXMud2FrZU1hdC51bmlmb3Jtcy51VGltZS52YWx1ZSA9IHRoaXMuZWxhcHNlZCAqIHRocmFzaCArIGkgKiAxLjM7XG5cbiAgICAgIGlmICh2aXMuaGVhZCkge1xuICAgICAgICB2aXMuaGVhZC5yb3RhdGlvbi54ID0gTWF0aC5zaW4obS5ib2JQaGFzZSAqIDEuMTUpICogMC4xNCAqIHRocmFzaDtcbiAgICAgICAgdmlzLmhlYWQucm90YXRpb24ueiA9IE1hdGguY29zKG0uYm9iUGhhc2UgKiAwLjg1KSAqIDAuMDk7XG4gICAgICB9XG5cbiAgICAgIGZvciAobGV0IHQgPSAwOyB0IDwgdmlzLnRlbnRhY2xlcy5sZW5ndGg7IHQrKykge1xuICAgICAgICBjb25zdCB0ZW50ID0gdmlzLnRlbnRhY2xlc1t0XTtcbiAgICAgICAgY29uc3QgcGhhc2UgPSBtLmJvYlBoYXNlICogMS40NSAqIHRocmFzaCArIHQgKiAwLjg1O1xuICAgICAgICBjb25zdCBzaWRlU2lnbiA9IHQgJSAyID09PSAwID8gMSA6IC0xO1xuICAgICAgICB0ZW50Lm9iai5yb3RhdGlvbi54ID0gdGVudC5iYXNlUnggKyBNYXRoLnNpbihwaGFzZSkgKiAwLjI4ICogdGhyYXNoO1xuICAgICAgICB0ZW50Lm9iai5yb3RhdGlvbi56ID0gdGVudC5iYXNlUnogKyBNYXRoLmNvcyhwaGFzZSAqIDAuOSkgKiAwLjIyICogc2lkZVNpZ247XG4gICAgICAgIHRlbnQub2JqLnJvdGF0aW9uLnkgPSB0ZW50LmJhc2VSeSArIE1hdGguc2luKHBoYXNlICogMC43KSAqIDAuMTYgKiBzaWRlU2lnbjtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgY2Fubm9uYmFsbHNcbiAgICBmb3IgKGNvbnN0IGIgb2YgdGhpcy5jYW5ub25iYWxscykge1xuICAgICAgaWYgKGIubGlmZSA8PSAwKSBjb250aW51ZTtcbiAgICAgIGIubGlmZSAtPSBkdDtcbiAgICAgIGIudnkgLT0gMjQgKiBkdDtcbiAgICAgIGIueCArPSBiLnZ4ICogZHQ7XG4gICAgICBiLnkgKz0gYi52eSAqIGR0O1xuICAgICAgYi56ICs9IGIudnogKiBkdDtcbiAgICAgIGIubWVzaC5wb3NpdGlvbi5zZXQoYi54LCBiLnksIGIueik7XG4gICAgICBpZiAoYi5saWZlIDw9IDApIHtcbiAgICAgICAgYi5tZXNoLnZpc2libGUgPSBmYWxzZTtcbiAgICAgIH1cbiAgICB9XG5cbiAgICAvLyBVcGRhdGUgcGFydGljbGVzXG4gICAgZm9yIChjb25zdCBwIG9mIHRoaXMucGFydGljbGVzKSB7XG4gICAgICBpZiAocC5saWZlIDw9IDApIGNvbnRpbnVlO1xuICAgICAgcC5saWZlIC09IGR0O1xuICAgICAgcC52eSAtPSBwLmdyYXZpdHkgKiBkdDtcbiAgICAgIHAubWVzaC5wb3NpdGlvbi54ICs9IHAudnggKiBkdDtcbiAgICAgIHAubWVzaC5wb3NpdGlvbi55ICs9IHAudnkgKiBkdDtcbiAgICAgIHAubWVzaC5wb3NpdGlvbi56ICs9IHAudnogKiBkdDtcbiAgICAgIHAubWVzaC5yb3RhdGlvbi54ICs9IGR0ICogNDtcbiAgICAgIHAubWVzaC5yb3RhdGlvbi55ICs9IGR0ICogNTtcbiAgICAgIGNvbnN0IGZyYWMgPSBNYXRoLm1heCgwLjAxLCBwLmxpZmUgLyBwLm1heExpZmUpO1xuICAgICAgcC5tZXNoLnNjYWxlLnNldFNjYWxhcihwLnNjYWxlMCAqIGZyYWMpO1xuICAgICAgaWYgKHAubGlmZSA8PSAwKSB7XG4gICAgICAgIHAubWVzaC52aXNpYmxlID0gZmFsc2U7XG4gICAgICB9XG4gICAgfVxuXG4gICAgLy8gVXBkYXRlIGNhbWVyYXNcbiAgICBpZiAoc2ltLnNjcmVlbiA9PT0gJ3RpdGxlJykge1xuICAgICAgY29uc3QgYSA9IHRoaXMuZWxhcHNlZCAqIDAuMTI7XG4gICAgICB0aGlzLnRpdGxlQ2FtZXJhLnBvc2l0aW9uLnNldChNYXRoLmNvcyhhKSAqIDI0NSwgMTE1LCBNYXRoLnNpbihhKSAqIDI0NSk7XG4gICAgICB0aGlzLnRpdGxlQ2FtZXJhLmxvb2tBdCgwLCAyLCAwKTtcbiAgICB9IGVsc2Uge1xuICAgICAgZm9yIChsZXQgaSA9IDA7IGkgPCBzaW0ucGxheWVyQ291bnQ7IGkrKykge1xuICAgICAgICBjb25zdCBwID0gc2ltLnBsYXllcnNbaSBhcyAwIHwgMV07XG4gICAgICAgIGNvbnN0IGNhbSA9IHRoaXMuY2FtZXJhc1tpXTtcbiAgICAgICAgY29uc3Qgc2hha2VYID0gcC5zaGFrZSA+IDAgPyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiBwLnNoYWtlICogMi4yIDogMDtcbiAgICAgICAgY29uc3Qgc2hha2VaID0gcC5zaGFrZSA+IDAgPyAoTWF0aC5yYW5kb20oKSAtIDAuNSkgKiBwLnNoYWtlICogMi4yIDogMDtcbiAgICAgICAgY29uc3QgbGVhZFggPSAtTWF0aC5zaW4ocC55YXcpICogcC5zcGVlZCAqIDAuMjI7XG4gICAgICAgIGNvbnN0IGxlYWRaID0gLU1hdGguY29zKHAueWF3KSAqIHAuc3BlZWQgKiAwLjIyO1xuICAgICAgICBjb25zdCBkZXNpcmVkWCA9IHAueCArIGxlYWRYICsgc2hha2VYO1xuICAgICAgICBjb25zdCBkZXNpcmVkWiA9IHAueiArIGxlYWRaICsgMjggKyBzaGFrZVo7XG4gICAgICAgIGNhbS5wb3NpdGlvbi54ICs9IChkZXNpcmVkWCAtIGNhbS5wb3NpdGlvbi54KSAqIE1hdGgubWluKDEsIGR0ICogNi41KTtcbiAgICAgICAgY2FtLnBvc2l0aW9uLnkgKz0gKDM5IC0gY2FtLnBvc2l0aW9uLnkpICogTWF0aC5taW4oMSwgZHQgKiA2LjUpO1xuICAgICAgICBjYW0ucG9zaXRpb24ueiArPSAoZGVzaXJlZFogLSBjYW0ucG9zaXRpb24ueikgKiBNYXRoLm1pbigxLCBkdCAqIDYuNSk7XG4gICAgICAgIGNhbS5sb29rQXQocC54ICsgbGVhZFggKiAwLjYgKyBzaGFrZVggKiAwLjQsIDEuMCwgcC56ICsgbGVhZFogKiAwLjYgKyBzaGFrZVogKiAwLjQpO1xuICAgICAgfVxuICAgIH1cbiAgfVxuXG4gIHByaXZhdGUgYXBwbHlWaWV3cG9ydEZvZyhzdG9ybUludGVuc2l0eTogbnVtYmVyLCBzd2VsbEludGVuc2l0eTogbnVtYmVyKTogdm9pZCB7XG4gICAgY29uc3QgZm9nID0gdGhpcy5zY2VuZS5mb2c7XG4gICAgaWYgKCEoZm9nIGluc3RhbmNlb2YgVEhSRUUuRm9nRXhwMikpIHJldHVybjtcbiAgICBjb25zdCB0ID0gTWF0aC5taW4oMSwgc3Rvcm1JbnRlbnNpdHkgKiAwLjkyICsgc3dlbGxJbnRlbnNpdHkgKiAwLjE2KTtcbiAgICB0aGlzLnRtcEZvZ0NvbG9yLmNvcHkodGhpcy5jYWxtRm9nQ29sb3IpLmxlcnAodGhpcy5zdG9ybUZvZ0NvbG9yLCB0KTtcbiAgICBmb2cuY29sb3IuY29weSh0aGlzLnRtcEZvZ0NvbG9yKTtcbiAgICBmb2cuZGVuc2l0eSA9IDAuMDAxMjUgKyBzdG9ybUludGVuc2l0eSAqIDAuMDA1NCArIHN3ZWxsSW50ZW5zaXR5ICogMC4wMDA1NTtcbiAgICAodGhpcy5vY2Vhbk1hdC51bmlmb3Jtcy51Rm9nQ29sb3IudmFsdWUgYXMgVEhSRUUuQ29sb3IpLmNvcHkoZm9nLmNvbG9yKTtcbiAgICB0aGlzLm9jZWFuTWF0LnVuaWZvcm1zLnVGb2dEZW5zaXR5LnZhbHVlID0gZm9nLmRlbnNpdHk7XG4gIH1cblxuICBwdWJsaWMgcmVuZGVyKHJlbmRlcmVyOiBUSFJFRS5XZWJHTFJlbmRlcmVyLCBzaW06IEdhbWVTaW11bGF0aW9uLCB3aWR0aDogbnVtYmVyLCBoZWlnaHQ6IG51bWJlcik6IHZvaWQge1xuICAgIGlmIChzaW0uc2NyZWVuID09PSAndGl0bGUnKSB7XG4gICAgICB0aGlzLmFwcGx5Vmlld3BvcnRGb2coMCwgMCk7XG4gICAgICByZW5kZXJlci5zZXRTY2lzc29yVGVzdChmYWxzZSk7XG4gICAgICByZW5kZXJlci5zZXRWaWV3cG9ydCgwLCAwLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICAgIHRoaXMudGl0bGVDYW1lcmEuYXNwZWN0ID0gd2lkdGggLyBNYXRoLm1heCgxLCBoZWlnaHQpO1xuICAgICAgdGhpcy50aXRsZUNhbWVyYS51cGRhdGVQcm9qZWN0aW9uTWF0cml4KCk7XG4gICAgICByZW5kZXJlci5yZW5kZXIodGhpcy5zY2VuZSwgdGhpcy50aXRsZUNhbWVyYSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgaWYgKHNpbS5wbGF5ZXJDb3VudCA9PT0gMSkge1xuICAgICAgLy8gU2luZ2xlLVBsYXllciBGdWxsLVNjcmVlbiBSZW5kZXIgKFBsYXllciAxKVxuICAgICAgdGhpcy5hcHBseVZpZXdwb3J0Rm9nKHNpbS5wbGF5ZXJzWzBdLmluU3Rvcm1JbnRlbnNpdHksIHNpbS5zd2VsbEludGVuc2l0eSk7XG4gICAgICByZW5kZXJlci5zZXRTY2lzc29yVGVzdChmYWxzZSk7XG4gICAgICByZW5kZXJlci5zZXRWaWV3cG9ydCgwLCAwLCB3aWR0aCwgaGVpZ2h0KTtcbiAgICAgIHRoaXMuY2FtZXJhc1swXS5hc3BlY3QgPSB3aWR0aCAvIE1hdGgubWF4KDEsIGhlaWdodCk7XG4gICAgICB0aGlzLmNhbWVyYXNbMF0udXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgICAgcmVuZGVyZXIucmVuZGVyKHRoaXMuc2NlbmUsIHRoaXMuY2FtZXJhc1swXSk7XG4gICAgICByZXR1cm47XG4gICAgfVxuXG4gICAgLy8gU3BsaXQtU2NyZWVuIDItUGxheWVyIFJlbmRlciAoTGVmdCA9IFAxLCBSaWdodCA9IFAyKVxuICAgIGNvbnN0IGhhbGZXID0gTWF0aC5mbG9vcih3aWR0aCAqIDAuNSk7XG4gICAgY29uc3QgcmlnaHRXID0gd2lkdGggLSBoYWxmVztcbiAgICByZW5kZXJlci5zZXRTY2lzc29yVGVzdCh0cnVlKTtcblxuICAgIC8vIExlZnQgdmlld3BvcnQ6IFBsYXllciAxICh3aXRoIFAxIHN0b3JtIGZvZyB0aW50KVxuICAgIHRoaXMuYXBwbHlWaWV3cG9ydEZvZyhzaW0ucGxheWVyc1swXS5pblN0b3JtSW50ZW5zaXR5LCBzaW0uc3dlbGxJbnRlbnNpdHkpO1xuICAgIHJlbmRlcmVyLnNldFZpZXdwb3J0KDAsIDAsIGhhbGZXLCBoZWlnaHQpO1xuICAgIHJlbmRlcmVyLnNldFNjaXNzb3IoMCwgMCwgaGFsZlcsIGhlaWdodCk7XG4gICAgdGhpcy5jYW1lcmFzWzBdLmFzcGVjdCA9IGhhbGZXIC8gTWF0aC5tYXgoMSwgaGVpZ2h0KTtcbiAgICB0aGlzLmNhbWVyYXNbMF0udXBkYXRlUHJvamVjdGlvbk1hdHJpeCgpO1xuICAgIHJlbmRlcmVyLnJlbmRlcih0aGlzLnNjZW5lLCB0aGlzLmNhbWVyYXNbMF0pO1xuXG4gICAgLy8gUmlnaHQgdmlld3BvcnQ6IFBsYXllciAyICh3aXRoIFAyIHN0b3JtIGZvZyB0aW50KVxuICAgIHRoaXMuYXBwbHlWaWV3cG9ydEZvZyhzaW0ucGxheWVyc1sxXS5pblN0b3JtSW50ZW5zaXR5LCBzaW0uc3dlbGxJbnRlbnNpdHkpO1xuICAgIHJlbmRlcmVyLnNldFZpZXdwb3J0KGhhbGZXLCAwLCByaWdodFcsIGhlaWdodCk7XG4gICAgcmVuZGVyZXIuc2V0U2Npc3NvcihoYWxmVywgMCwgcmlnaHRXLCBoZWlnaHQpO1xuICAgIHRoaXMuY2FtZXJhc1sxXS5hc3BlY3QgPSByaWdodFcgLyBNYXRoLm1heCgxLCBoZWlnaHQpO1xuICAgIHRoaXMuY2FtZXJhc1sxXS51cGRhdGVQcm9qZWN0aW9uTWF0cml4KCk7XG4gICAgcmVuZGVyZXIucmVuZGVyKHRoaXMuc2NlbmUsIHRoaXMuY2FtZXJhc1sxXSk7XG5cbiAgICByZW5kZXJlci5zZXRTY2lzc29yVGVzdChmYWxzZSk7XG4gIH1cbn1cbiJdLAogICJtYXBwaW5ncyI6ICI7QUFBQSxZQUFZQSxZQUFXOzs7QUM0RHZCLElBQU0sMEJBQTBCO0FBR2hDLElBQU0sbUJBQW1CLG9CQUFJLFFBQTJCO0FBRXhELFNBQVMsZ0JBQThDO0FBQ3JELFNBQVEsV0FBK0M7QUFDekQ7QUFFQSxTQUFTLGdCQUNQLFNBQ0EsSUFDWTtBQUNaLE1BQUksaUJBQWlCLElBQUksT0FBTyxHQUFHO0FBQ2pDLFdBQU8sUUFBUSxPQUFPLElBQUksTUFBTSx3QkFBd0IsQ0FBQztBQUFBLEVBQzNEO0FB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QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQTtBQUFBO0FBQUE7QUFBQSxJQXVKbEIsQ0FBQztBQUNELFVBQU0sUUFBUSxJQUFVLFlBQUssVUFBVSxLQUFLLFFBQVE7QUFDcEQsVUFBTSxnQkFBZ0I7QUFDdEIsU0FBSyxNQUFNLElBQUksS0FBSztBQUdwQixhQUFTLElBQUksR0FBRyxJQUFJLEtBQUssS0FBSztBQUM1QixZQUFNLElBQUksSUFBVSxZQUFLLEtBQUssVUFBVSxLQUFLLE9BQU87QUFDcEQsUUFBRSxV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SUFBSSxjQUFjO0FBQ2xCLElBQU0sV0FBVyxJQUFJO0FBRXJCLFNBQVMsUUFBUSxNQUFvQjtBQUNuQyx3QkFBc0IsT0FBTztBQUM3QixRQUFNLE9BQU8sSUFBSTtBQUNqQixRQUFNLEtBQUssS0FBSyxJQUFJLE1BQU0sU0FBUyxHQUFHLElBQUk7QUFFMUMsTUFBSSxDQUFDLFVBQVUsQ0FBQyxJQUFJLFdBQVcsR0FBRztBQUNoQyxRQUFJLElBQUksV0FBVyxXQUFXO0FBQzVCLFlBQU0sU0FBUyxXQUFXO0FBQzFCLHFCQUFlO0FBQ2YsYUFBTyxlQUFlLFVBQVU7QUFDOUIsWUFBSSxLQUFLLFVBQVUsTUFBTTtBQUN6Qix1QkFBZTtBQUFBLE1BQ2pCO0FBQ0EsaUJBQVcsTUFBTSxJQUFJLFlBQVksR0FBRztBQUNsQyw0QkFBb0IsSUFBSSxJQUFJO0FBQUEsTUFDOUI7QUFBQSxJQUNGO0FBQ0EsVUFBTSxjQUFjLEtBQUssRUFBRTtBQUMzQixRQUFJLE9BQU8sR0FBRztBQUNkLFFBQUksa0JBQWtCLEtBQUssTUFBTSxTQUFTLE9BQU8sTUFBTTtBQUN2RCxXQUFPLEtBQU0sUUFBUSxJQUFJLFlBQVk7QUFBQSxFQUN2QztBQUVBLFFBQU0sT0FBTyxVQUFVLEtBQUssT0FBTyxNQUFNO0FBQzNDO0FBRUEsZUFBZSxPQUFzQjtBQUVuQyxRQUFNLGVBQWUsTUFDbEIsS0FBSztBQUFBLElBQ0osS0FBSztBQUFBLElBQ0wsUUFBUTtBQUFBLElBQ1IsUUFBUTtBQUFBLElBQ1IsTUFBTTtBQUFBLElBQ04sT0FBTztBQUFBLElBQ1AsUUFBUTtBQUFBLElBQ1IsT0FBTztBQUFBLElBQ1AsT0FBTztBQUFBLElBQ1AsU0FBUztBQUFBLElBQ1QsT0FBTztBQUFBLEVBQ1QsQ0FBQyxFQUNBLEtBQUssTUFBTTtBQUNWLGtCQUFjO0FBQUEsRUFDaEIsQ0FBQyxFQUNBLE1BQU0sTUFBTTtBQUNYLGtCQUFjO0FBQUEsRUFDaEIsQ0FBQztBQUVILFFBQU0sUUFBUSxJQUFJLENBQUMsTUFBTSxXQUFXLEdBQUcsR0FBRyxZQUFZLENBQUM7QUFDdkQsUUFBTSxjQUFjLEtBQUssS0FBSztBQUM5QixRQUFNLGNBQWM7QUFBQSxJQUNsQjtBQUFBLElBQ0EsT0FBTyxNQUFNO0FBQUEsSUFDYixRQUFRLE1BQU07QUFBQSxFQUNoQixDQUFDO0FBRUQsTUFBSSxTQUFTO0FBQ2IsTUFBSSxPQUFPLEdBQUc7QUFDZCxTQUFPLEtBQU0sUUFBUSxJQUFJLFlBQVk7QUFDckMsd0JBQXNCLE9BQU87QUFDL0I7QUFFQSxLQUFLLEVBQUUsTUFBTSxDQUFDLFFBQVE7QUFDcEIsVUFBUSxNQUFNLGdCQUFnQixHQUFHO0FBQ2pDLE1BQUksU0FBUztBQUNmLENBQUM7IiwKICAibmFtZXMiOiBbIlRIUkVFIiwgInRpbWVyIiwgInNpbSIsICJ3aWR0aCIsICJoZWlnaHQiLCAiVEhSRUUiLCAicmVuZGVyZXIiLCAiVEhSRUUiLCAic2ltIiwgInJlbmRlcmVyIiwgIndpZHRoIiwgImhlaWdodCJdCn0K
