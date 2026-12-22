import * as THREE from 'three';
import {
  ARTIFACTS,
  DIFFICULTY_SETTINGS,
  getOwnerColorCss,
  ISLAND_DEFS,
  MAX_AI_CAPTAINS,
  MAX_ESCORT_SHIPS,
  MERCHANT_DEFS,
  TEAM_HEX,
  WORLD_HALF_SIZE,
} from './constants';
import type { GameSimulation } from './simulation';
import type { AIDifficulty, ArtifactId } from './types';

export interface HudCallbacks {
  onStart: (
    p1Name: string,
    p2Name: string,
    aiCount: number,
    difficulty: AIDifficulty,
    playerCount: 1 | 2,
  ) => void;
  onRestart: () => void;
  onReturnToTitle: () => void;
  onToggleMute: () => boolean;
  onAction: (
    playerId: 0 | 1,
    action: 'primary' | 'tradeCollect' | 'secondary' | 'feed' | 'drink' | 'repair' | 'lock',
  ) => void;
}

const DIFF_DESCRIPTIONS: Record<AIDifficulty, string> = {
  easy: 'Mostly weaker AI crews • 3 storms • 8 sea monsters • Forgiving crew mood.',
  moderate: 'Balanced AI fleet • 4 dynamic storms • 11 sea monsters.',
  competitive: 'Mostly strong AI crews • 6 fierce storms • 15 monsters • Harsh mood drain.',
};

const ARTIFACT_ICONS: Record<ArtifactId, string> = {
  swift_wind:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polygon points="16.2 7.8 14.1 14.1 7.8 16.2 9.9 9.9 16.2 7.8" fill="currentColor"/></svg>',
  kraken_cannon:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="13" r="6" fill="currentColor" fill-opacity="0.25"/><path d="M16 8l4-4M18 4h3v3M7 17l-3 3"/></svg>',
  bottomless_rum:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="6" ry="2.5"/><path d="M6 5v14c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V5"/><path d="M6 12c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5"/></svg>',
  siren_hull:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3.5v5.5c0 4.8-3.4 8.2-8 9.5-4.6-1.3-8-4.7-8-9.5V6.5L12 3z" fill="currentColor" fill-opacity="0.25"/></svg>',
};

interface PooledBadge {
  el: HTMLDivElement;
  dot: HTMLSpanElement;
  text: HTMLSpanElement;
  reloadWrap?: HTMLDivElement;
  reloadFill?: HTMLDivElement;
  reloadText?: HTMLSpanElement;
  lastText: string;
  lastColor: string;
  lastRaiding: boolean;
  lastLocked: boolean;
  visible: boolean;
}

export class GameHud {
  private titleOverlay = document.getElementById('title-overlay')!;
  private hudOverlay = document.getElementById('hud-overlay')!;
  private helpModal = document.getElementById('help-modal')!;
  private gameoverOverlay = document.getElementById('gameover-overlay')!;
  private btnStart = document.getElementById('btn-start') as HTMLButtonElement;
  private btnMute = document.getElementById('btn-mute') as HTMLButtonElement;
  private inputP1 = document.getElementById('input-p1') as HTMLInputElement;
  private inputP2 = document.getElementById('input-p2') as HTMLInputElement;
  private inputAiCount = document.getElementById('input-ai-count') as HTMLInputElement;
  private aiCountVal = document.getElementById('ai-count-val')!;
  private diffDesc = document.getElementById('diff-desc')!;
  private titleCrest = document.getElementById('title-crest')!;
  private captainGrid = document.getElementById('captain-grid')!;
  private p1SetupLabel = document.getElementById('p1-setup-label')!;
  private helpP1Title = document.getElementById('help-p1-title')!;
  private minimapCanvas = document.getElementById('minimap-canvas') as HTMLCanvasElement;
  private minimapCtx: CanvasRenderingContext2D;
  private selectedDifficulty: AIDifficulty = 'moderate';
  private selectedPlayerCount: 1 | 2 = 2;
  private lastScreen = '';
  private lastArtifactKeys: [string, string] = ['', ''];

  // Pooled world-space crew badges for each viewport (Left/Full=P1, Right=P2)
  private badgePools: [
    { players: PooledBadge[]; escorts: PooledBadge[]; ais: PooledBadge[]; merchants: PooledBadge[]; islands: PooledBadge[] },
    { players: PooledBadge[]; escorts: PooledBadge[]; ais: PooledBadge[]; merchants: PooledBadge[]; islands: PooledBadge[] },
  ];
  private projVec = new THREE.Vector3();

  constructor(private callbacks: HudCallbacks) {
    this.minimapCtx = this.minimapCanvas.getContext('2d')!;

    document.querySelectorAll<HTMLButtonElement>('#mode-group .mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = Number(btn.dataset.mode) === 1 ? 1 : 2;
        this.applyPlayerModeUI(mode);
      });
    });

    this.inputAiCount.addEventListener('input', () => {
      const n = Number(this.inputAiCount.value) || 4;
      this.aiCountVal.textContent = `${n} ${n === 1 ? 'Rival' : 'Rivals'}`;
    });

    document.querySelectorAll<HTMLButtonElement>('#diff-group .diff-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = btn.dataset.diff as AIDifficulty;
        if (!d || !(d in DIFFICULTY_SETTINGS)) return;
        this.selectedDifficulty = d;
        document.querySelectorAll<HTMLButtonElement>('#diff-group .diff-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
        this.diffDesc.textContent = DIFF_DESCRIPTIONS[d];
      });
    });

    this.btnStart.addEventListener('click', () => {
      if (this.btnStart.disabled) return;
      const aiCount = Math.max(1, Math.min(MAX_AI_CAPTAINS, Number(this.inputAiCount.value) || 4));
      this.callbacks.onStart(
        this.inputP1.value,
        this.inputP2.value,
        aiCount,
        this.selectedDifficulty,
        this.selectedPlayerCount,
      );
    });

    document.getElementById('btn-restart')!.addEventListener('click', () => {
      this.callbacks.onRestart();
    });

    document.getElementById('btn-menu')?.addEventListener('click', () => {
      this.callbacks.onReturnToTitle();
    });

    this.btnMute.addEventListener('click', () => {
      const muted = this.callbacks.onToggleMute();
      this.btnMute.textContent = muted ? 'Sound: Off' : 'Sound: On';
    });

    document.getElementById('btn-help')!.addEventListener('click', () => this.toggleHelp());
    document.getElementById('btn-close-help')!.addEventListener('click', () => this.toggleHelp(false));

    // Action bar buttons
    document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = Number(btn.dataset.p) as 0 | 1;
        const act = btn.dataset.act as 'primary' | 'tradeCollect' | 'secondary' | 'feed' | 'drink' | 'repair' | 'lock';
        this.callbacks.onAction(pid, act);
      });
    });

    // Build pooled crew count badges for both viewports
    const container0 = document.getElementById('world-labels-p1')!;
    const container1 = document.getElementById('world-labels-p2')!;
    this.badgePools = [this.createBadgePool(container0), this.createBadgePool(container1)];
  }

  private applyPlayerModeUI(mode: 1 | 2): void {
    this.selectedPlayerCount = mode;
    const isSingle = mode === 1;
    document.querySelectorAll<HTMLButtonElement>('#mode-group .mode-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.mode) === mode);
    });
    this.captainGrid.classList.toggle('single-player', isSingle);
    this.titleCrest.textContent = isSingle ? 'Maritime Empire • 1 Player' : 'Maritime Empire • 2 Players';
    this.p1SetupLabel.textContent = isSingle ? 'Player 1' : 'Player 1 (Left Screen)';
  }

  private createBadge(parent: HTMLElement, extraClass = '', withReload = false): PooledBadge {
    const el = document.createElement('div');
    el.className = extraClass ? `crew-badge ${extraClass}` : 'crew-badge';
    const topRow = document.createElement('div');
    topRow.className = 'cb-row';
    const dot = document.createElement('span');
    dot.className = 'cb-dot';
    const text = document.createElement('span');
    topRow.appendChild(dot);
    topRow.appendChild(text);
    el.appendChild(topRow);

    let reloadWrap: HTMLDivElement | undefined;
    let reloadFill: HTMLDivElement | undefined;
    let reloadText: HTMLSpanElement | undefined;
    if (withReload) {
      reloadWrap = document.createElement('div');
      reloadWrap.className = 'badge-reload';
      const track = document.createElement('div');
      track.className = 'badge-reload-track';
      reloadFill = document.createElement('div');
      reloadFill.className = 'badge-reload-fill';
      track.appendChild(reloadFill);
      reloadText = document.createElement('span');
      reloadText.className = 'badge-reload-text';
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
      lastText: '',
      lastColor: '',
      lastRaiding: false,
      lastLocked: false,
      visible: false,
    };
  }

  private createBadgePool(parent: HTMLElement) {
    const players: PooledBadge[] = [];
    for (let i = 0; i < 2; i++) players.push(this.createBadge(parent, 'player-ship', true));
    const escorts: PooledBadge[] = [];
    for (let i = 0; i < MAX_ESCORT_SHIPS * (2 + MAX_AI_CAPTAINS); i++) escorts.push(this.createBadge(parent));
    const ais: PooledBadge[] = [];
    for (let i = 0; i < MAX_AI_CAPTAINS; i++) ais.push(this.createBadge(parent));
    const merchants: PooledBadge[] = [];
    for (let i = 0; i < MERCHANT_DEFS.length; i++) merchants.push(this.createBadge(parent, 'merchant'));
    const islands: PooledBadge[] = [];
    for (let i = 0; i < ISLAND_DEFS.length; i++) islands.push(this.createBadge(parent));
    return { players, escorts, ais, merchants, islands };
  }

  private hideBadge(b: PooledBadge): void {
    if (b.visible) {
      b.visible = false;
      b.el.style.display = 'none';
    }
  }

  private placeBadge(
    b: PooledBadge,
    wx: number,
    wy: number,
    wz: number,
    cam: THREE.PerspectiveCamera,
    viewW: number,
    viewH: number,
    label: string,
    colorCss: string,
    raiding = false,
    reloadRemaining = 0,
    reloadMax = 1,
    locked = false,
  ): void {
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

    // Keep inside viewport bounds with small margin
    if (sx < 14 || sx > viewW - 14 || sy < 52 || sy > viewH - 42) {
      this.hideBadge(b);
      return;
    }

    if (!b.visible) {
      b.visible = true;
      b.el.style.display = 'inline-flex';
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
      b.el.classList.toggle('raiding', raiding);
    }
    if (b.lastLocked !== locked) {
      b.lastLocked = locked;
      b.el.classList.toggle('locked', locked);
    }
    if (b.reloadWrap && b.reloadFill && b.reloadText) {
      if (reloadRemaining > 0.02 && reloadMax > 0) {
        const pct = Math.max(0, Math.min(100, (1 - reloadRemaining / reloadMax) * 100));
        b.reloadWrap.style.display = 'flex';
        b.reloadFill.style.width = `${pct.toFixed(1)}%`;
        b.reloadText.textContent = `Cannon ${reloadRemaining.toFixed(1)}s`;
      } else {
        b.reloadWrap.style.display = 'none';
      }
    }
    b.el.style.transform = `translate3d(${Math.round(sx)}px, ${Math.round(sy)}px, 0) translate(-50%, -100%)`;
  }

  public updateWorldBadges(
    sim: GameSimulation,
    cameras: [THREE.PerspectiveCamera, THREE.PerspectiveCamera],
    width: number,
    height: number,
  ): void {
    const hidePool = (v: 0 | 1) => {
      const pool = this.badgePools[v];
      for (const b of pool.players) this.hideBadge(b);
      for (const b of pool.escorts) this.hideBadge(b);
      for (const b of pool.ais) this.hideBadge(b);
      for (const b of pool.merchants) this.hideBadge(b);
      for (const b of pool.islands) this.hideBadge(b);
    };

    if (sim.screen !== 'playing') {
      hidePool(0);
      hidePool(1);
      return;
    }

    const isSingle = sim.playerCount === 1;
    if (isSingle) {
      hidePool(1);
    }

    const halfW = Math.floor(width * 0.5);
    const rightW = width - halfW;
    const viewWidths = isSingle ? [width, 0] : [halfW, rightW];
    const viewCount = isSingle ? 1 : 2;

    for (let v = 0; v < viewCount; v++) {
      const cam = cameras[v];
      const vw = viewWidths[v];
      const pool = this.badgePools[v];
      const viewerLockedOwner = sim.players[v as 0 | 1].lockedTargetOwnerId;

      // Ensure projection matrices match current viewport
      cam.aspect = vw / Math.max(1, height);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();

      // 1. Player ships (active players only)
      for (let i = 0; i < 2; i++) {
        if (i >= sim.playerCount) {
          this.hideBadge(pool.players[i]);
          continue;
        }
        const p = sim.players[i as 0 | 1];
        if (p.sinking) {
          this.hideBadge(pool.players[i]);
          continue;
        }
        const active = sim.getActiveCrew(p);
        const crewStr = active < p.crew ? `${active}/${p.crew}` : `${p.crew}`;
        const isLocked = i !== v && viewerLockedOwner === p.id;
        const label =
          i === v
            ? `Crew ${crewStr}`
            : isLocked
              ? `LOCKED • ${p.name} • ${crewStr}`
              : `${p.name} • ${crewStr}`;
        this.placeBadge(
          pool.players[i],
          p.x,
          6.8 + p.waveHeave,
          p.z,
          cam,
          vw,
          height,
          label,
          TEAM_HEX[i],
          p.activeRaidIslandId !== null,
          i === v ? p.cannonCooldown : 0,
          p.cannonCooldownMax,
          isLocked,
        );
      }

      // 1.5. Captured Escort Ships
      const activeEscorts = sim.escorts.filter((e) => e.hp > 0);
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
          height,
          `${esc.name}`,
          getOwnerColorCss(esc.ownerId),
          false,
        );
      }

      // 2. AI Rival Captain Ships
      for (let i = 0; i < pool.ais.length; i++) {
        const ai = sim.aiCaptains[i];
        const badge = pool.ais[i];
        if (!ai || ai.respawnTimer > 0) {
          this.hideBadge(badge);
          continue;
        }
        const isLocked = viewerLockedOwner === ai.ownerId;
        const label = isLocked
          ? `LOCKED • ${ai.name} • HP ${Math.round(ai.hp)} • Crew ${ai.crew}`
          : `${ai.name} • Crew ${ai.crew}`;
        this.placeBadge(
          badge,
          ai.x,
          6.5 + ai.waveHeave,
          ai.z,
          cam,
          vw,
          height,
          label,
          ai.colorCss,
          ai.activeRaidIslandId !== null,
          0,
          1,
          isLocked,
        );
      }

      // 3. Roaming Merchant Ships
      for (let i = 0; i < sim.merchants.length; i++) {
        const ms = sim.merchants[i];
        const badge = pool.merchants[i];
        if (!badge) continue;
        this.placeBadge(
          badge,
          ms.x,
          6.2 + ms.waveHeave,
          ms.z,
          cam,
          vw,
          height,
          `Merchant • Crew ${ms.crew}`,
          '#2ecc71',
          false,
        );
      }

      // 4. Colonized & Neutral Islands (Garrison / Crew counts)
      for (let i = 0; i < sim.islands.length; i++) {
        const isl = sim.islands[i];
        const badge = pool.islands[i];
        if (!badge) continue;
        const color = getOwnerColorCss(isl.owner);
        const label =
          isl.owner === -1 && isl.garrison === 0
            ? 'Free • Crew 0'
            : `Crew ${isl.garrison}`;
        this.placeBadge(
          badge,
          isl.x,
          7.6,
          isl.z,
          cam,
          vw,
          height,
          label,
          color,
          isl.underRaidBy !== null,
        );
      }
    }
  }

  public setReady(): void {
    this.btnStart.disabled = false;
    this.btnStart.dataset.gate = 'ready';
    this.btnStart.textContent = 'Start Game';
  }

  public toggleHelp(force?: boolean): void {
    const show = force !== undefined ? force : !this.helpModal.classList.contains('visible');
    this.helpModal.classList.toggle('visible', show);
  }

  public isHelpOpen(): boolean {
    return this.helpModal.classList.contains('visible');
  }

  public spawnFloatingText(playerId: 0 | 1, text: string): void {
    const stack = document.getElementById(playerId === 0 ? 'p1-float-stack' : 'p2-float-stack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'float-pop';
    el.textContent = text;
    stack.appendChild(el);
    window.setTimeout(() => {
      el.remove();
    }, 2700);
  }

  public update(sim: GameSimulation): void {
    const isSingle = sim.playerCount === 1;
    this.hudOverlay.classList.toggle('single-player', isSingle);
    this.helpModal.classList.toggle('single-player', isSingle);
    this.helpP1Title.textContent = isSingle ? 'Player 1 Controls' : 'Player 1 (Left)';

    if (sim.screen !== this.lastScreen) {
      this.lastScreen = sim.screen;
      this.titleOverlay.classList.toggle('hidden', sim.screen !== 'title');
      this.hudOverlay.classList.toggle('active', sim.screen === 'playing');
      this.gameoverOverlay.classList.toggle('visible', sim.screen === 'gameover');
      if (sim.screen === 'gameover') {
        this.renderGameOver(sim);
      }
    }

    if (sim.screen !== 'playing') return;

    // Top shared bar
    const mins = Math.floor(sim.timeRemaining / 60);
    const secs = Math.floor(sim.timeRemaining % 60);
    document.getElementById('top-timer')!.textContent =
      `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    const c0 = sim.getOwnedIslandCount(0);
    document.getElementById('top-p1-islands')!.textContent = `${c0} ${c0 === 1 ? 'Island' : 'Islands'}`;
    if (!isSingle) {
      const c1 = sim.getOwnedIslandCount(1);
      document.getElementById('top-p2-islands')!.textContent = `${c1} ${c1 === 1 ? 'Island' : 'Islands'}`;
    }

    // Per-player panels & storm atmosphere
    for (let i = 0; i < sim.playerCount; i++) {
      const p = sim.players[i as 0 | 1];
      const prefix = i === 0 ? 'p1' : 'p2';
      const activeCrew = sim.getActiveCrew(p);

      document.getElementById(`${prefix}-name`)!.textContent = p.name;
      const crewLabel =
        activeCrew < p.crew ? `Crew: ${activeCrew}/${p.crew}` : `Crew: ${p.crew}`;
      document.getElementById(`${prefix}-crew`)!.textContent = crewLabel;

      const hpPct = Math.round((p.hp / p.maxHp) * 100);
      document.getElementById(`${prefix}-hp-val`)!.textContent = `${Math.round(p.hp)}/${Math.round(p.maxHp)}`;
      (document.getElementById(`${prefix}-hp-bar`) as HTMLElement).style.width = `${hpPct}%`;

      document.getElementById(`${prefix}-en-val`)!.textContent = `${Math.round(p.energy)}%`;
      (document.getElementById(`${prefix}-en-bar`) as HTMLElement).style.width = `${Math.round(p.energy)}%`;

      document.getElementById(`${prefix}-sat-val`)!.textContent = `${Math.round(p.satisfaction)}%`;
      (document.getElementById(`${prefix}-sat-bar`) as HTMLElement).style.width = `${Math.round(p.satisfaction)}%`;

      // Cannon reload indicator (HUD bar + primary button fill)
      const cannonWrap = document.getElementById(`${prefix}-cannon-wrap`);
      const cannonVal = document.getElementById(`${prefix}-cannon-val`);
      const cannonBar = document.getElementById(`${prefix}-cannon-bar`) as HTMLElement | null;
      const primaryBtn = document.getElementById(`${prefix}-primary-btn`) as HTMLElement | null;
      const reloading = p.cannonCooldown > 0.02 && p.cannonCooldownMax > 0;
      const reloadPct = reloading
        ? Math.max(0, Math.min(100, (1 - p.cannonCooldown / p.cannonCooldownMax) * 100))
        : 100;
      if (cannonWrap && cannonVal && cannonBar) {
        cannonWrap.classList.toggle('reloading', reloading);
        cannonWrap.classList.toggle('ready', !reloading);
        cannonVal.textContent = reloading
          ? `Cannons: ${p.cannonCooldown.toFixed(1)}s`
          : 'Cannons: Ready';
        cannonBar.style.width = `${reloadPct.toFixed(1)}%`;
      }
      if (primaryBtn) {
        primaryBtn.classList.toggle('reloading', reloading);
        primaryBtn.style.setProperty('--reload-pct', `${reloadPct.toFixed(1)}%`);
      }

      document.getElementById(`${prefix}-food`)!.textContent = `${Math.floor(p.food)}`;
      document.getElementById(`${prefix}-drinks`)!.textContent = `${Math.floor(p.drinks)}`;
      document.getElementById(`${prefix}-supplies`)!.textContent = `${Math.floor(p.supplies)}`;
      document.getElementById(`${prefix}-gold`)!.textContent = `${Math.floor(p.gold)}`;
      document.getElementById(`${prefix}-speed`)!.textContent = `Lv.${p.speedLevel}`;
      const fleetEl = document.getElementById(`${prefix}-fleet`);
      if (fleetEl) {
        fleetEl.textContent = `${sim.getPlayerEscorts(i as 0 | 1).length}/${MAX_ESCORT_SHIPS}`;
      }
      const lockBtn = document.getElementById(`${prefix}-lock-btn`);
      if (lockBtn) {
        lockBtn.classList.toggle('active', p.lockedTargetOwnerId !== null);
      }

      // Storm atmosphere vignette & tactical weather indicator
      const stormFx = document.getElementById(`${prefix}-storm-fx`) as HTMLElement | null;
      if (stormFx) {
        stormFx.style.opacity = (p.inStormIntensity * 0.85).toFixed(2);
      }
      const weatherEl = document.getElementById(`${prefix}-weather`) as HTMLElement | null;
      if (weatherEl) {
        if (p.inStormIntensity > 0.16) {
          const isTail = p.stormWindAlign > 0.3;
          const isHead = p.stormWindAlign < -0.3;
          weatherEl.textContent = isTail
            ? `STORM: ${p.stormName} • Tailwind +Speed`
            : isHead
              ? `STORM: ${p.stormName} • Headwind`
              : `STORM: ${p.stormName} • Crosswind`;
          weatherEl.classList.add('visible');
          weatherEl.classList.toggle('tailwind', isTail);
          weatherEl.classList.toggle('headwind', isHead);
        } else if (sim.swellIntensity > 0.45) {
          weatherEl.textContent = 'Heavy Ocean Swell';
          weatherEl.classList.add('visible');
          weatherEl.classList.remove('tailwind', 'headwind');
        } else {
          weatherEl.classList.remove('visible', 'tailwind', 'headwind');
        }
      }

      // Artifact badges (only re-render DOM when list changes)
      const artKey = p.artifacts.join(',');
      if (artKey !== this.lastArtifactKeys[i]) {
        this.lastArtifactKeys[i] = artKey;
        const artRow = document.getElementById(`${prefix}-artifacts`);
        if (artRow) {
          artRow.classList.toggle('has-items', p.artifacts.length > 0);
          artRow.innerHTML = p.artifacts
            .map((aid) => {
              const def = ARTIFACTS[aid];
              return `<span class="artifact-badge" style="border-color:${def.color};color:${def.color}" title="${def.name}: ${def.description}">${ARTIFACT_ICONS[aid]}<span>${def.shortName}</span></span>`;
            })
            .join('');
        }
      }

      document.getElementById(`${prefix}-repair-btn`)!.classList.toggle('active', p.repairing);

      // Alert banner
      const alertEl = document.getElementById(`${prefix}-alert`)!;
      if (p.alert) {
        alertEl.textContent = p.alert.text;
        alertEl.classList.add('visible');
        alertEl.classList.toggle('info', p.alert.kind === 'info');
      } else {
        alertEl.classList.remove('visible');
      }

      // Active Raid Box
      const raidBox = document.getElementById(`${prefix}-raid-box`)!;
      if (p.activeRaidIslandId !== null) {
        const isl = sim.islands[p.activeRaidIslandId];
        const atkPow = Math.round(sim.getPlayerCombatPower(p));
        const defPow = Math.round(sim.getIslandDefensePower(isl, p.id));
        raidBox.classList.add('visible');
        document.getElementById(`${prefix}-raid-title`)!.textContent = `Raid: ${isl.name}`;
        document.getElementById(`${prefix}-raid-atk`)!.textContent = `Power ${atkPow} (Crew ${activeCrew})`;
        document.getElementById(`${prefix}-raid-def`)!.textContent = `Def ${defPow} (Garr. ${isl.garrison})`;
        (document.getElementById(`${prefix}-raid-bar`) as HTMLElement).style.width =
          `${Math.round(isl.raidProgress * 100)}%`;
      } else {
        raidBox.classList.remove('visible');
      }

      // Context Prompt
      const promptEl = document.getElementById(`${prefix}-prompt`)!;
      if (p.contextPrompt) {
        promptEl.textContent = p.contextPrompt;
        promptEl.classList.add('visible');
      } else {
        promptEl.classList.remove('visible');
      }
    }

    this.drawMinimap(sim);
  }

  private drawMinimap(sim: GameSimulation): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Ocean backdrop
    ctx.fillStyle = '#0c3b5e';
    ctx.fillRect(0, 0, w, h);

    const toMap = (v: number, size: number) => ((v + WORLD_HALF_SIZE) / (WORLD_HALF_SIZE * 2)) * (size - 16) + 8;
    const radiusScale = (w - 16) / (WORLD_HALF_SIZE * 2);

    // Dynamic Storm Zones (drawn beneath islands/ships so territory stays clear)
    for (const s of sim.storms) {
      const sx = toMap(s.x, w);
      const sy = toMap(s.z, h);
      const sr = Math.max(7, s.radius * radiusScale);
      ctx.save();
      ctx.translate(sx, sy);

      // Dark storm cloud fill
      ctx.beginPath();
      ctx.arc(0, 0, sr, 0, Math.PI * 2);
      ctx.fillStyle = s.lightningFlash > 0.2 ? 'rgba(170, 224, 255, 0.34)' : 'rgba(18, 42, 68, 0.56)';
      ctx.fill();

      // Swirling dashed perimeter ring
      ctx.setLineDash([4, 3]);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = s.lightningFlash > 0.2 ? '#e6f8ff' : 'rgba(126, 214, 255, 0.85)';
      ctx.beginPath();
      ctx.arc(0, 0, sr, sim.elapsed * 0.8, sim.elapsed * 0.8 + Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Wind direction arrow inside storm
      ctx.rotate(s.windAngle);
      ctx.strokeStyle = 'rgba(175, 232, 255, 0.85)';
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

    // Regular Islands
    for (const isl of sim.islands) {
      const mx = toMap(isl.x, w);
      const my = toMap(isl.z, h);
      const r = Math.max(3.6, (isl.radius / WORLD_HALF_SIZE) * w * 0.58);
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.fillStyle = getOwnerColorCss(isl.owner);
      ctx.fill();
      ctx.lineWidth = isl.underRaidBy !== null ? 2.4 : 1.0;
      ctx.strokeStyle = isl.underRaidBy !== null ? '#ffffff' : '#102438';
      ctx.stroke();
    }

    // Discovered Hidden Treasure Islands (fog-of-war: hidden until discovered)
    const pulse = 0.55 + 0.45 * Math.sin(sim.elapsed * 4.5);
    for (const ti of sim.treasureIslands) {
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
      ctx.lineTo(4.0, 0);
      ctx.lineTo(0, 4.8);
      ctx.lineTo(-4.0, 0);
      ctx.closePath();
      ctx.fillStyle = ti.looted ? '#6e757c' : '#ffd54f';
      ctx.fill();
      ctx.lineWidth = 1.3;
      ctx.strokeStyle = ti.looted ? '#2c3640' : '#fff8dc';
      ctx.stroke();
      ctx.restore();
    }

    // Sea monsters (orange Krakens)
    for (const m of sim.monsters) {
      if (m.hp <= 0) continue;
      const mx = toMap(m.x, w);
      const my = toMap(m.z, h);
      ctx.beginPath();
      ctx.arc(mx, my, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = '#e87a3d';
      ctx.fill();
    }

    // Peaceful roaming Merchant Ships (gold-bordered teal squares)
    for (const ms of sim.merchants) {
      const mx = toMap(ms.x, w);
      const my = toMap(ms.z, h);
      ctx.save();
      ctx.translate(mx, my);
      ctx.fillStyle = '#ffd54f';
      ctx.fillRect(-2.8, -2.8, 5.6, 5.6);
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = '#1abc9c';
      ctx.strokeRect(-2.8, -2.8, 5.6, 5.6);
      ctx.restore();
    }

    // AI Rival Captain Ships (colored diamonds with dark outline)
    for (const ai of sim.aiCaptains) {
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
      ctx.strokeStyle = '#091523';
      ctx.stroke();
      ctx.restore();
    }

    // Captured Escort Fleet ships (smaller team-colored triangles)
    for (const esc of sim.escorts) {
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
      ctx.lineWidth = 1.0;
      ctx.strokeStyle = '#fff5dc';
      ctx.stroke();
      ctx.restore();
    }

    // Active Player ships & Lock-On Target Reticles
    for (let i = 0; i < sim.playerCount; i++) {
      const p = sim.players[i as 0 | 1];
      const locked = sim.getLockedTargetInfo(p);
      if (locked) {
        const lx = toMap(locked.x, w);
        const ly = toMap(locked.z, h);
        ctx.save();
        ctx.beginPath();
        ctx.arc(lx, ly, 6.0 + pulse * 1.4, 0, Math.PI * 2);
        ctx.strokeStyle = '#ff5e57';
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
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = TEAM_HEX[i as 0 | 1];
      ctx.stroke();
      ctx.restore();
    }
  }

  private renderGameOver(sim: GameSimulation): void {
    const title = document.getElementById('winner-title')!;
    const reason = document.getElementById('winner-reason')!;
    const stats = document.getElementById('winner-stats')!;

    if (sim.winnerId === -1) {
      title.textContent = 'Draw!';
    } else if (sim.winnerId === 0 || sim.winnerId === 1) {
      title.textContent = `${sim.players[sim.winnerId].name} Wins!`;
    } else {
      const ai = sim.aiCaptains[sim.winnerId - 2];
      title.textContent = `${ai ? ai.name : 'AI Rival'} Wins!`;
    }
    reason.textContent = sim.winReason;

    if (sim.playerCount === 1) {
      const p0 = sim.players[0];
      let topAi = sim.aiCaptains[0] || null;
      let topAiScore = topAi ? sim.getAIImperialScore(topAi) : -1;
      for (const ai of sim.aiCaptains) {
        const sc = sim.getAIImperialScore(ai);
        if (sc > topAiScore) {
          topAiScore = sc;
          topAi = ai;
        }
      }

      const p0Card = `
        <div class="help-box">
          <h3 style="color:${TEAM_HEX[0]}">${p0.name}</h3>
          Islands: <b>${sim.getOwnedIslandCount(0)}</b><br/>
          Ship Crew: <b>${p0.crew}</b><br/>
          Gold: <b>${Math.floor(p0.gold)}</b> • Trades: <b>${p0.tradesCompleted}</b><br/>
          Artifacts Held: <b>${p0.artifacts.length}</b><br/>
          Prisoners Captured: <b>${p0.prisonersCaptured}</b><br/>
          Empire Score: <b>${sim.getImperialScore(0)}</b>
        </div>
      `;
      const aiCard = topAi
        ? `
          <div class="help-box">
            <h3 style="color:${topAi.colorCss}">${topAi.name} (Top AI)</h3>
            Islands: <b>${sim.getOwnedIslandCount(topAi.ownerId)}</b><br/>
            Ship Crew: <b>${topAi.crew}</b><br/>
            Gold: <b>${Math.floor(topAi.gold)}</b><br/>
            Supplies: <b>${Math.floor(topAi.supplies)}</b><br/>
            Strength Tier: <b>${topAi.tier.charAt(0).toUpperCase() + topAi.tier.slice(1)}</b><br/>
            Empire Score: <b>${topAiScore}</b>
          </div>
        `
        : '';
      stats.innerHTML = p0Card + aiCard;
      return;
    }

    stats.innerHTML = sim.players
      .map((p, idx) => {
        const oid = idx as 0 | 1;
        return `
          <div class="help-box">
            <h3 style="color:${TEAM_HEX[oid]}">${p.name}</h3>
            Islands: <b>${sim.getOwnedIslandCount(oid)}</b><br/>
            Ship Crew: <b>${p.crew}</b><br/>
            Gold: <b>${Math.floor(p.gold)}</b> • Trades: <b>${p.tradesCompleted}</b><br/>
            Artifacts Held: <b>${p.artifacts.length}</b><br/>
            Prisoners Captured: <b>${p.prisonersCaptured}</b><br/>
            Empire Score: <b>${sim.getImperialScore(oid)}</b>
          </div>
        `;
      })
      .join('');
  }
}
