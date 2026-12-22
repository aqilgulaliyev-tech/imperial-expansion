import * as THREE from 'three';
import { createAudio } from '@pillowfort/web-kit/audio';
import { GameHud } from './hud';
import { warmupShaders } from './shaderWarmup';
import { GameSimulation } from './simulation';
import type { PlayerInput, SimEvent } from './types';
import { GameWorld } from './world';

const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const sim = new GameSimulation();
const world = new GameWorld();
const audio = createAudio({ bgmVolume: 0.38, sfxVolume: 0.65, defaultSfxMinGapMs: 70 });

let audioUnlocked = false;
let audioLoaded = false;
let paused = false;
let width = window.innerWidth;
let height = window.innerHeight;

function resize(): void {
  width = Math.max(1, window.innerWidth);
  height = Math.max(1, window.innerHeight);
  renderer.setSize(width, height, false);
}
window.addEventListener('resize', resize);
resize();

canvas.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  paused = true;
});
canvas.addEventListener('webglcontextrestored', () => {
  paused = false;
});

function unlockAndStartMusic(): void {
  if (!audioUnlocked) {
    audioUnlocked = true;
    audio.unlock();
  }
  if (audioLoaded && !audio.isMuted()) {
    audio.playBgm('bgm', { loop: true, volume: 0.36, fadeMs: 600 });
  }
}

function playEventAudio(ev: SimEvent): void {
  if (!audioUnlocked || !audioLoaded) return;
  let distAtten = 1.0;
  if (ev.playerId === undefined && (ev.type === 'cannon' || ev.type === 'cannon_hit' || ev.type === 'brawl' || ev.type === 'splash')) {
    const d0 = Math.hypot(sim.players[0].x - ev.x, sim.players[0].z - ev.z);
    const minD =
      sim.playerCount === 2
        ? Math.min(d0, Math.hypot(sim.players[1].x - ev.x, sim.players[1].z - ev.z))
        : d0;
    if (minD > 130) return;
    distAtten = Math.max(0.15, 1 - minD / 130);
  }
  switch (ev.type) {
    case 'cannon':
      audio.playSfx('cannon', { volume: 0.72 * distAtten, jitter: 0.08 });
      break;
    case 'splash':
    case 'cannon_hit':
      audio.playSfx('splash', { volume: 0.55 * distAtten, jitter: 0.1 });
      break;
    case 'coin':
    case 'territory_shift':
      audio.playSfx('coin', { volume: 0.75 });
      break;
    case 'trade':
      audio.playSfx('coin', { volume: 0.72, rate: 1.12 });
      audio.playSfx('cheer', { volume: 0.45 });
      break;
    case 'alert':
      audio.playSfx('alert', { volume: 0.78 });
      break;
    case 'repair':
      audio.playSfx('repair', { volume: 0.52, minGapMs: 300 });
      break;
    case 'cheer':
      audio.playSfx('cheer', { volume: 0.65 });
      break;
    case 'brawl':
      audio.playSfx('brawl', { volume: 0.68 * distAtten });
      break;
    case 'monster':
      audio.playSfx('monster', { volume: 0.72 });
      break;
    case 'treasure_discover':
      audio.playSfx('coin', { volume: 0.65, rate: 1.25 });
      break;
    case 'treasure_claim':
      audio.playSfx('coin', { volume: 0.85 });
      audio.playSfx('cheer', { volume: 0.75 });
      break;
    case 'capture':
      audio.playSfx('coin', { volume: 0.82, rate: 1.08 });
      audio.playSfx('cheer', { volume: 0.8 });
      break;
    case 'lightning': {
      // Distant thunder if an active player is reasonably close to the storm strike
      const d0 = Math.hypot(sim.players[0].x - ev.x, sim.players[0].z - ev.z);
      const minD =
        sim.playerCount === 2
          ? Math.min(d0, Math.hypot(sim.players[1].x - ev.x, sim.players[1].z - ev.z))
          : d0;
      if (minD < 95) {
        const vol = Math.max(0.18, 0.5 * (1 - minD / 95));
        audio.playSfx('cannon', { volume: vol, rate: 0.44, minGapMs: 900 });
      }
      break;
    }
  }
}

function handleEventFeedback(ev: SimEvent, playAudio: boolean): void {
  world.spawnEventVfx(ev);
  if (playAudio) playEventAudio(ev);
  if (
    (ev.type === 'treasure_claim' || ev.type === 'trade' || ev.type === 'capture') &&
    ev.playerId !== undefined &&
    ev.label
  ) {
    hud.spawnFloatingText(ev.playerId, ev.label);
  }
}

function handleAction(
  playerId: 0 | 1,
  action: 'primary' | 'tradeCollect' | 'secondary' | 'feed' | 'drink' | 'repair' | 'lock',
): void {
  if (sim.screen !== 'playing') return;
  if (playerId === 1 && sim.playerCount === 1) return;
  unlockAndStartMusic();
  if (action === 'primary') sim.triggerPrimary(playerId);
  else if (action === 'tradeCollect') sim.triggerTradeCollect(playerId);
  else if (action === 'secondary') sim.triggerSecondary(playerId);
  else if (action === 'feed') sim.triggerFeed(playerId);
  else if (action === 'drink') sim.triggerDrink(playerId);
  else if (action === 'repair') sim.triggerRepairToggle(playerId);
  else if (action === 'lock') sim.triggerLockOn(playerId);
}

const hud = new GameHud({
  onStart: (p1Name, p2Name, aiCount, difficulty, playerCount) => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx('click', { volume: 0.5 });
    sim.startMatch(p1Name, p2Name, aiCount, difficulty, playerCount);
  },
  onRestart: () => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx('click', { volume: 0.5 });
    sim.startMatch(sim.players[0].name, sim.players[1].name, sim.aiCount, sim.difficulty, sim.playerCount);
  },
  onReturnToTitle: () => {
    unlockAndStartMusic();
    if (audioLoaded) audio.playSfx('click', { volume: 0.5 });
    sim.screen = 'title';
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  onToggleMute: () => {
    unlockAndStartMusic();
    audio.toggleMute();
    return audio.isMuted();
  },
  onAction: handleAction,
});

// Keyboard & Gamepad Input
const keys = new Set<string>();
window.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  if (e.code === 'KeyH') {
    if (sim.screen === 'playing') hud.toggleHelp();
    return;
  }
  if (e.code === 'Escape' && hud.isHelpOpen()) {
    hud.toggleHelp(false);
    return;
  }

  if (sim.screen === 'playing' && !hud.isHelpOpen()) {
    if (
      e.code === 'Space' ||
      e.code === 'ArrowUp' ||
      e.code === 'ArrowDown' ||
      e.code === 'ArrowLeft' ||
      e.code === 'ArrowRight' ||
      e.code === 'Slash'
    ) {
      e.preventDefault();
    }

    if (!keys.has(e.code)) {
      // P1 discrete actions
      if (e.code === 'KeyE') handleAction(0, 'primary');
      else if (e.code === 'KeyT') handleAction(0, 'tradeCollect');
      else if (e.code === 'KeyQ') handleAction(0, 'secondary');
      else if (e.code === 'KeyF') handleAction(0, 'feed');
      else if (e.code === 'KeyR') handleAction(0, 'drink');
      else if (e.code === 'KeyC') handleAction(0, 'repair');
      else if (e.code === 'KeyG' || e.code === 'KeyX') handleAction(0, 'lock');

      // P2 discrete actions (only in 2-player mode)
      else if (sim.playerCount === 2 && (e.code === 'Enter' || e.code === 'NumpadEnter')) handleAction(1, 'primary');
      else if (sim.playerCount === 2 && e.code === 'KeyP') handleAction(1, 'tradeCollect');
      else if (sim.playerCount === 2 && (e.code === 'Slash' || e.code === 'Backspace')) handleAction(1, 'secondary');
      else if (sim.playerCount === 2 && (e.code === 'KeyM' || e.code === 'Comma')) handleAction(1, 'feed');
      else if (sim.playerCount === 2 && e.code === 'Period') handleAction(1, 'drink');
      else if (sim.playerCount === 2 && (e.code === 'Semicolon' || e.code === 'Quote' || e.code === 'KeyL')) handleAction(1, 'repair');
      else if (sim.playerCount === 2 && (e.code === 'KeyO' || e.code === 'KeyK')) handleAction(1, 'lock');
    }
  }
  keys.add(e.code);
});

window.addEventListener('keyup', (e) => {
  keys.delete(e.code);
});

const prevPadButtons: [boolean[], boolean[]] = [[], []];

function readInputs(): [PlayerInput, PlayerInput] {
  const p1: PlayerInput = {
    forward: (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0),
    turn: (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0),
    boost: keys.has('Space'),
  };
  const p2: PlayerInput =
    sim.playerCount === 2
      ? {
          forward: (keys.has('ArrowUp') ? 1 : 0) - (keys.has('ArrowDown') ? 1 : 0),
          turn: (keys.has('ArrowRight') ? 1 : 0) - (keys.has('ArrowLeft') ? 1 : 0),
          boost: keys.has('ShiftRight') || keys.has('Numpad0'),
        }
      : { forward: 0, turn: 0, boost: false };

  // Optional hardware gamepad support (Pad 0 -> P1, Pad 1 -> P2)
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  const targets: [PlayerInput, PlayerInput] = [p1, p2];
  for (let i = 0; i < sim.playerCount; i++) {
    const gp = pads[i];
    if (!gp) continue;
    const axX = Math.abs(gp.axes[0] || 0) > 0.2 ? gp.axes[0] : 0;
    const axY = Math.abs(gp.axes[1] || 0) > 0.2 ? -gp.axes[1] : 0;
    if (axX !== 0) targets[i].turn = axX;
    if (axY !== 0) targets[i].forward = axY;
    if (gp.buttons[7]?.pressed || gp.buttons[5]?.pressed) targets[i].boost = true;

    const btnNow = [
      !!gp.buttons[0]?.pressed, // A -> primary (raid/combat)
      !!gp.buttons[1]?.pressed, // B -> secondary (retreat/upgrade)
      !!gp.buttons[2]?.pressed, // X -> feed
      !!gp.buttons[3]?.pressed, // Y -> drink
      !!gp.buttons[4]?.pressed, // LB -> repair
      !!gp.buttons[6]?.pressed, // LT -> trade/collect
    ];
    const prev = prevPadButtons[i];
    if (btnNow[0] && !prev[0]) handleAction(i as 0 | 1, 'primary');
    if (btnNow[1] && !prev[1]) handleAction(i as 0 | 1, 'secondary');
    if (btnNow[2] && !prev[2]) handleAction(i as 0 | 1, 'feed');
    if (btnNow[3] && !prev[3]) handleAction(i as 0 | 1, 'drink');
    if (btnNow[4] && !prev[4]) handleAction(i as 0 | 1, 'repair');
    if (btnNow[5] && !prev[5]) handleAction(i as 0 | 1, 'tradeCollect');
    prevPadButtons[i] = btnNow;
  }

  return [p1, p2];
}

// Expose deterministic window.game handle
window.game = {
  state: sim.getSnapshot(),
  sim(seconds: number) {
    const fixed = 1 / 60;
    const steps = Math.max(1, Math.round(seconds / fixed));
    const idle: [PlayerInput, PlayerInput] = [
      { forward: 0, turn: 0, boost: false },
      { forward: 0, turn: 0, boost: false },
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
    window.game!.state = sim.getSnapshot();
  },
  pause() {
    paused = true;
  },
  resume() {
    paused = false;
  },
  startMatch(
    p1Name?: string,
    p2Name?: string,
    aiCount?: number,
    difficulty?: 'easy' | 'moderate' | 'competitive',
    playerCount?: 1 | 2,
  ) {
    sim.startMatch(p1Name || 'Captain Rowan', p2Name || 'Captain Thorne', aiCount, difficulty, playerCount);
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  triggerAction(playerId: 0 | 1, action: 'primary' | 'tradeCollect' | 'secondary' | 'feed' | 'drink' | 'repair' | 'lock') {
    handleAction(playerId, action);
    for (const ev of sim.drainEvents()) {
      handleEventFeedback(ev, false);
    }
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToIsland(playerId: 0 | 1, islandId: number) {
    const isl = sim.islands[islandId];
    if (!isl) return;
    const p = sim.players[playerId];
    p.x = isl.dockX;
    p.z = isl.dockZ;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToTreasure(playerId: 0 | 1, treasureIndex: number) {
    const ti = sim.treasureIslands[treasureIndex];
    if (!ti) return;
    const p = sim.players[playerId];
    p.x = ti.dockX;
    p.z = ti.dockZ;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToMerchant(playerId: 0 | 1, merchantIndex: number) {
    const ms = sim.merchants[merchantIndex];
    if (!ms) return;
    const p = sim.players[playerId];
    p.x = ms.x + 8.5;
    p.z = ms.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToRival(playerId: 0 | 1) {
    const p = sim.players[playerId];
    const rival = sim.players[playerId === 0 ? 1 : 0];
    p.x = rival.x + 12.0;
    p.z = rival.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToStorm(playerId: 0 | 1, stormIndex: number) {
    const s = sim.storms[stormIndex];
    if (!s) return;
    const p = sim.players[playerId];
    p.x = s.x;
    p.z = s.z;
    p.speed = 0;
    sim.step(1 / 60, [
      { forward: 0, turn: 0, boost: false },
      { forward: 0, turn: 0, boost: false },
    ]);
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToAI(playerId: 0 | 1, aiIndex: number) {
    const ai = sim.aiCaptains[aiIndex];
    if (!ai) return;
    const p = sim.players[playerId];
    p.x = ai.x + 11.0;
    p.z = ai.z;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
  teleportPlayerToMonster(playerId: 0 | 1, monsterIndex: number) {
    const m = sim.monsters[monsterIndex];
    if (!m) return;
    const p = sim.players[playerId];
    p.x = m.x + 12.0;
    p.z = m.z + 6.0;
    p.speed = 0;
    world.syncAndUpdate(sim, 0.016);
    hud.update(sim);
    hud.updateWorldBadges(sim, world.cameras, width, height);
    window.game!.state = sim.getSnapshot();
  },
};

const timer = new THREE.Timer();
let accumulator = 0;
const FIXED_DT = 1 / 60;

function animate(time: number): void {
  requestAnimationFrame(animate);
  timer.update(time);
  const dt = Math.min(timer.getDelta(), 0.05);

  if (!paused && !hud.isHelpOpen()) {
    if (sim.screen === 'playing') {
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
    window.game!.state = sim.getSnapshot();
  }

  world.render(renderer, sim, width, height);
}

async function boot(): Promise<void> {
  // Load 3D GLB models and audio tracks in parallel
  const audioPromise = audio
    .load({
      bgm: 'assets/audio/bgm_nautical.mp3',
      cannon: 'assets/audio/cannon.wav',
      splash: 'assets/audio/splash.wav',
      coin: 'assets/audio/coin.wav',
      alert: 'assets/audio/alert.wav',
      repair: 'assets/audio/repair.wav',
      cheer: 'assets/audio/cheer.wav',
      brawl: 'assets/audio/brawl.wav',
      monster: 'assets/audio/monster.wav',
      click: 'assets/audio/click.wav',
    })
    .then(() => {
      audioLoaded = true;
    })
    .catch(() => {
      audioLoaded = false;
    });

  await Promise.all([world.loadAssets(sim), audioPromise]);
  world.syncAndUpdate(sim, 0.016);
  await warmupShaders({
    renderer,
    scene: world.scene,
    camera: world.titleCamera,
  });

  hud.setReady();
  hud.update(sim);
  window.game!.state = sim.getSnapshot();
  requestAnimationFrame(animate);
}

boot().catch((err) => {
  console.error('Boot failed:', err);
  hud.setReady();
});
