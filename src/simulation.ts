import {
  AI_CAPTAIN_NAMES,
  AI_PALETTE,
  AI_SPAWN_POINTS,
  ARTIFACT_IDS,
  ARTIFACTS,
  BOARDING_RANGE,
  CANNON_RANGE,
  COLONIZE_MIN_GARRISON,
  DIFFICULTY_SETTINGS,
  DOCK_INTERACT_RADIUS,
  DRINK_COST,
  DRINK_SAT_GAIN,
  ESCORT_CANNON_COOLDOWN,
  ESCORT_CREW_THRESHOLD,
  FEED_ENERGY_GAIN,
  FEED_FOOD_COST,
  ISLAND_DEFS,
  ISLAND_RAID_TICK_SEC,
  ISLANDS_TO_WIN,
  LOCK_ON_BREAK_RANGE,
  LOCK_ON_RANGE,
  MATCH_DURATION_SEC,
  MAX_AI_CAPTAINS,
  MAX_ESCORT_SHIPS,
  MERCHANT_DEFS,
  MERCHANT_TRADE_RANGE,
  MONSTER_AGGRO_RANGE,
  MONSTER_HIT_RANGE,
  MONSTER_HOMES,
  PLAYER_CANNON_COOLDOWN,
  PLAYER_START_X,
  PLAYER_START_Z,
  PLAYER_WARNING_CANNON_COOLDOWN,
  REPAIR_CREW_ASSIGNED,
  REPAIR_HP_PER_SEC,
  SHIP_BASE_SPEED,
  SHIP_BOARDING_COOLDOWN,
  SHIP_TURN_SPEED,
  SINK_ANIM_DURATION,
  STARTING_DRINKS,
  STARTING_FOOD,
  STARTING_GOLD,
  STORM_BOOST_HULL_STRAIN,
  STORM_DEFS,
  STORM_HEADWIND_PENALTY,
  STORM_HULL_DPS,
  STORM_MOOD_DPS,
  STORM_TAILWIND_BONUS,
  TRADE_RANGE,
  TREASURE_DISCOVERY_RADIUS,
  TREASURE_INTERACT_RADIUS,
  TREASURE_ISLAND_NAMES,
  TREASURE_QUADRANT_ANCHORS,
  TREASURE_REWARD_DRINKS,
  TREASURE_REWARD_FOOD,
  TREASURE_REWARD_GOLD,
  TREASURE_REWARD_SUPPLIES,
  UPGRADE_BASE_COST,
  WORLD_HALF_SIZE,
} from './constants';
import type {
  AICaptainState,
  AIDifficulty,
  AIStrengthTier,
  ArtifactId,
  EscortShipState,
  GameSnapshot,
  IslandState,
  MerchantShipState,
  OwnerId,
  PlayerInput,
  PlayerState,
  ScreenState,
  SeaMonsterState,
  SimEvent,
  SinkingShipState,
  StormZoneState,
  TreasureIslandState,
} from './types';

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function dist2D(ax: number, az: number, bx: number, bz: number): number {
  return Math.hypot(ax - bx, az - bz);
}

function normalizeAngle(a: number): number {
  let out = a;
  while (out > Math.PI) out -= Math.PI * 2;
  while (out < -Math.PI) out += Math.PI * 2;
  return out;
}

export class GameSimulation {
  public screen: ScreenState = 'title';
  public timeRemaining = MATCH_DURATION_SEC;
  public elapsed = 0;
  public winnerId: OwnerId = -1;
  public winReason = '';
  public aiCount = 4;
  public difficulty: AIDifficulty = 'moderate';
  public playerCount: 1 | 2 = 2;
  public players: [PlayerState, PlayerState];
  public escorts: EscortShipState[] = [];
  private nextEscortId = 1;
  public sinkingShips: SinkingShipState[] = [];
  private nextSinkId = 1;
  public aiCaptains: AICaptainState[] = [];
  public islands: IslandState[] = [];
  public treasureIslands: TreasureIslandState[] = [];
  public monsters: SeaMonsterState[] = [];
  public merchants: MerchantShipState[] = [];
  public storms: StormZoneState[] = [];
  public swellIntensity = 0;
  public swellAngle = 0.62;
  public events: SimEvent[] = [];

  constructor() {
    this.players = [this.createPlayer(0, 'Captain Rowan'), this.createPlayer(1, 'Captain Thorne')];
    this.resetWorld('Captain Rowan', 'Captain Thorne', 4, 'moderate');
  }

  private createPlayer(id: 0 | 1, name: string): PlayerState {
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
      contextPrompt: '',
      turnVel: 0,
      inStormIntensity: 0,
      stormWindAlign: 0,
      stormName: '',
      stormAlertCooldown: 0,
      waveHeave: 0,
      wavePitch: 0,
      waveRoll: 0,
      lockedTargetOwnerId: null,
      sinking: null,
    };
  }

  public hasArtifact(p: PlayerState, artifactId: ArtifactId): boolean {
    return p.artifacts.includes(artifactId);
  }

  private generateTreasureIslands(): TreasureIslandState[] {
    // Shuffle the 4 unique artifacts so each match assigns them to different hidden islands
    const shuffledArtifacts = ARTIFACT_IDS.slice();
    for (let i = shuffledArtifacts.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffledArtifacts[i];
      shuffledArtifacts[i] = shuffledArtifacts[j];
      shuffledArtifacts[j] = tmp;
    }

    const placed: TreasureIslandState[] = [];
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

      // Orient dock roughly toward the map center for smooth approach
      const dockAngle = Math.atan2(-chosenZ, -chosenX);
      placed.push({
        id: q,
        name: TREASURE_ISLAND_NAMES[q] || `Hidden Isle ${q + 1}`,
        x: chosenX,
        z: chosenZ,
        radius,
        dockAngle,
        dockX: chosenX + Math.cos(dockAngle) * (radius + 3.0),
        dockZ: chosenZ + Math.sin(dockAngle) * (radius + 3.0),
        artifactId: shuffledArtifacts[q % shuffledArtifacts.length],
        discovered: false,
        discoveredBy: -1,
        looted: false,
        lootedBy: -1,
      });
    }

    return placed;
  }

  private pickStrengthTier(weights: [number, number, number]): AIStrengthTier {
    const r = Math.random();
    if (r < weights[0]) return 'weak';
    if (r < weights[0] + weights[1]) return 'average';
    return 'strong';
  }

  private generateAICaptains(count: number, difficulty: AIDifficulty): AICaptainState[] {
    const diffCfg = DIFFICULTY_SETTINGS[difficulty];
    const names = AI_CAPTAIN_NAMES.slice();
    for (let i = names.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = names[i];
      names[i] = names[j];
      names[j] = tmp;
    }

    const result: AICaptainState[] = [];
    for (let i = 0; i < count; i++) {
      // Ensure visible strength variety when spawning multiple AI ships
      let tier: AIStrengthTier;
      if (count >= 3 && i === 0) {
        tier = difficulty === 'easy' ? 'weak' : difficulty === 'competitive' ? 'strong' : 'average';
      } else if (count >= 3 && i === 1) {
        tier = difficulty === 'easy' ? 'average' : difficulty === 'competitive' ? 'strong' : 'strong';
      } else if (count >= 4 && i === count - 1) {
        tier = difficulty === 'competitive' ? 'average' : 'weak';
      } else {
        tier = this.pickStrengthTier(diffCfg.tierWeights);
      }

      const palette = AI_PALETTE[i % AI_PALETTE.length];
      const spawn = AI_SPAWN_POINTS[i % AI_SPAWN_POINTS.length];
      const sx = clamp(spawn.x + (Math.random() - 0.5) * 18, -WORLD_HALF_SIZE + 26, WORLD_HALF_SIZE - 26);
      const sz = clamp(spawn.z + (Math.random() - 0.5) * 18, -WORLD_HALF_SIZE + 26, WORLD_HALF_SIZE - 26);

      const crew =
        tier === 'weak'
          ? 6 + Math.floor(Math.random() * 4)
          : tier === 'average'
            ? 10 + Math.floor(Math.random() * 4)
            : 14 + Math.floor(Math.random() * 5);
      const maxCrew = tier === 'weak' ? 22 : tier === 'average' ? 30 : 40;
      const maxHp = tier === 'weak' ? 85 : tier === 'average' ? 105 : 128;
      const skill =
        tier === 'weak'
          ? 0.65 + Math.random() * 0.16
          : tier === 'average'
            ? 0.90 + Math.random() * 0.18
            : 1.15 + Math.random() * 0.22;
      const speedLevel = tier === 'weak' ? 1 : tier === 'average' ? (Math.random() < 0.4 ? 2 : 1) : Math.random() < 0.45 ? 3 : 2;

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
        weaponsBonus: tier === 'strong' ? 1 : 0,
        energy: 90,
        satisfaction: 88,
        speedLevel,
        cannonCooldown: 2.5,
        boardingCooldown: 0,
        tradeCooldown: 0,
        activeRaidIslandId: null,
        targetType: 'explore',
        targetId: -1,
        targetX: 0,
        targetZ: 0,
        decisionTimer: 0.4 + i * 0.25,
        respawnTimer: 0,
        inStormIntensity: 0,
        waveHeave: 0,
        wavePitch: 0,
        waveRoll: 0,
      });
    }
    return result;
  }

  public resetWorld(
    p1Name: string,
    p2Name: string,
    aiCount = this.aiCount,
    difficulty: AIDifficulty = this.difficulty,
    playerCount: 1 | 2 = this.playerCount,
  ): void {
    const clean1 = p1Name.trim() || 'Captain Rowan';
    const clean2 = p2Name.trim() || 'Captain Thorne';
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
    this.winReason = '';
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
      raidAttackerStartCrew: 0,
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
      bobPhase: i * 1.7,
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
        waveRoll: 0,
      };
    });

    this.swellIntensity = 0;
    this.swellAngle = 0.62;
    const activeStormDefs = STORM_DEFS.slice(0, diffCfg.stormCount);
    this.storms = activeStormDefs.map((def, idx) => {
      const x = clamp(
        def.orbitCenterX + Math.cos(def.orbitPhase) * def.orbitRadiusX,
        -WORLD_HALF_SIZE + def.radius + 10,
        WORLD_HALF_SIZE - def.radius - 10,
      );
      const z = clamp(
        def.orbitCenterZ + Math.sin(def.orbitPhase * 1.15) * def.orbitRadiusZ,
        -WORLD_HALF_SIZE + def.radius + 10,
        WORLD_HALF_SIZE - def.radius - 10,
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
        orbitSpeed: def.orbitSpeed,
      };
    });

    this.aiCaptains = this.generateAICaptains(this.aiCount, this.difficulty);
  }

  public startMatch(
    p1Name: string,
    p2Name: string,
    aiCount = this.aiCount,
    difficulty: AIDifficulty = this.difficulty,
    playerCount: 1 | 2 = this.playerCount,
  ): void {
    this.resetWorld(p1Name, p2Name, aiCount, difficulty, playerCount);
    this.screen = 'playing';
    const diffLabel = DIFFICULTY_SETTINGS[this.difficulty].label;
    const msg = `Voyage begun (${this.aiCount} AI Rivals • ${diffLabel})! Watch crew counts & storm fronts!`;
    this.setAlert(this.players[0], msg, 'info', 4.4);
    if (this.playerCount === 2) {
      this.setAlert(this.players[1], msg, 'info', 4.4);
    }
  }

  public drainEvents(): SimEvent[] {
    if (this.events.length === 0) return [];
    const copy = this.events.slice();
    this.events.length = 0;
    return copy;
  }

  public getActiveCrew(p: PlayerState): number {
    const repairUsed = p.repairing ? Math.min(REPAIR_CREW_ASSIGNED, Math.max(0, p.crew - 1)) : 0;
    return Math.max(0, p.crew - repairUsed - p.brawlIncapacitated);
  }

  public computeCombatPower(
    crew: number,
    energy: number,
    satisfaction: number,
    weaponsBonus = 0,
  ): number {
    const energyMult = 0.5 + 0.5 * clamp(energy / 100, 0, 1);
    const satMult = 0.5 + 0.5 * clamp(satisfaction / 100, 0, 1);
    const weaponMult = 1 + weaponsBonus * 0.12;
    return crew * energyMult * satMult * weaponMult;
  }

  public getEscortsByOwner(ownerId: OwnerId): EscortShipState[] {
    return this.escorts.filter((e) => e.ownerId === ownerId && e.hp > 0);
  }

  public getPlayerEscorts(playerId: 0 | 1): EscortShipState[] {
    return this.getEscortsByOwner(playerId);
  }

  public getPlayerCombatPower(p: PlayerState): number {
    const escortBonus = 1 + this.getPlayerEscorts(p.id).length * 0.15;
    return this.computeCombatPower(this.getActiveCrew(p), p.energy, p.satisfaction, p.weaponsBonus) * escortBonus;
  }

  public getLockedTargetInfo(
    p: PlayerState,
  ): { ownerId: OwnerId; name: string; x: number; z: number; hp: number; maxHp: number; crew: number; dist: number } | null {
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
        dist: dist2D(p.x, p.z, rival.x, rival.z),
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
      dist: dist2D(p.x, p.z, ai.x, ai.z),
    };
  }

  private validateLockOn(p: PlayerState): void {
    if (p.lockedTargetOwnerId === null) return;
    const info = this.getLockedTargetInfo(p);
    if (!info || info.dist > LOCK_ON_BREAK_RANGE) {
      p.lockedTargetOwnerId = null;
    }
  }

  public triggerLockOn(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];

    // If currently locked on, toggle off
    if (p.lockedTargetOwnerId !== null) {
      p.lockedTargetOwnerId = null;
      this.setAlert(p, 'Target lock disengaged.', 'info', 1.5);
      return;
    }

    // Find nearest valid enemy ship (rival player in 2P or AI captain) within LOCK_ON_RANGE
    let bestOwner: OwnerId | null = null;
    let bestName = '';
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
      this.setAlert(p, `Locked onto ${bestName}! Cannons & escorts focused for close raid.`, 'info', 2.4);
    } else {
      this.setAlert(p, 'No enemy fleet in lock-on range — sail closer!', 'info', 1.8);
    }
  }

  public getAICombatPower(ai: AICaptainState): number {
    const escortBonus = 1 + this.getEscortsByOwner(ai.ownerId).length * 0.15;
    return this.computeCombatPower(ai.crew, ai.energy, ai.satisfaction, ai.weaponsBonus) * escortBonus;
  }

  public getIslandDefensePower(isl: IslandState, attackerOwnerId: OwnerId = -99): number {
    let defEnergy = 80;
    let defSat = 80;
    let nearbyBonus = 0;

    if (isl.owner === 0 || isl.owner === 1) {
      const ownerCap = this.players[isl.owner];
      defEnergy = ownerCap.energy;
      defSat = ownerCap.satisfaction;
      if (
        isl.owner !== attackerOwnerId &&
        dist2D(ownerCap.x, ownerCap.z, isl.dockX, isl.dockZ) <= DOCK_INTERACT_RADIUS + 8
      ) {
        nearbyBonus = this.getPlayerCombatPower(ownerCap) * 0.75;
      }
    } else if (isl.owner >= 2) {
      const ownerAI = this.aiCaptains[isl.owner - 2];
      if (ownerAI && ownerAI.respawnTimer <= 0) {
        defEnergy = ownerAI.energy;
        defSat = ownerAI.satisfaction;
        if (
          isl.owner !== attackerOwnerId &&
          dist2D(ownerAI.x, ownerAI.z, isl.dockX, isl.dockZ) <= DOCK_INTERACT_RADIUS + 8
        ) {
          nearbyBonus = this.getAICombatPower(ownerAI) * 0.75;
        }
      }
    }

    return this.computeCombatPower(isl.garrison, defEnergy, defSat, 0) + nearbyBonus;
  }

  private findRespawnLocation(
    ownerId: OwnerId,
    fromX: number,
    fromZ: number,
    fallbackX: number,
    fallbackZ: number,
  ): { x: number; z: number; islandName: string | null } {
    let best: IslandState | null = null;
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
        x: clamp(best.dockX + Math.cos(best.dockAngle) * 6.0, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14),
        z: clamp(best.dockZ + Math.sin(best.dockAngle) * 6.0, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14),
        islandName: best.name,
      };
    }
    return { x: fallbackX, z: fallbackZ, islandName: null };
  }

  public getOwnedIslandCount(owner: OwnerId): number {
    let count = 0;
    for (const isl of this.islands) {
      if (isl.owner === owner) count++;
    }
    return count;
  }

  public getImperialScore(owner: 0 | 1): number {
    const p = this.players[owner];
    const owned = this.getOwnedIslandCount(owner);
    let garrisonTotal = 0;
    for (const isl of this.islands) {
      if (isl.owner === owner) garrisonTotal += isl.garrison;
    }
    return (
      owned * 120 +
      (p.crew + garrisonTotal) * 10 +
      Math.floor(p.supplies) +
      p.prisonersCaptured * 15 +
      p.tradesCompleted * 15 +
      Math.floor(p.gold)
    );
  }

  public getAIImperialScore(ai: AICaptainState): number {
    const owned = this.getOwnedIslandCount(ai.ownerId);
    let garrisonTotal = 0;
    for (const isl of this.islands) {
      if (isl.owner === ai.ownerId) garrisonTotal += isl.garrison;
    }
    return owned * 120 + (ai.crew + garrisonTotal) * 10 + Math.floor(ai.supplies) + Math.floor(ai.gold);
  }

  private setAlert(p: PlayerState, text: string, kind: 'danger' | 'info', duration = 3.5): void {
    p.alert = { text, kind, timer: duration };
  }

  private nearestDock(p: PlayerState): IslandState | null {
    let best: IslandState | null = null;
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

  private nearestTreasureDock(p: PlayerState): TreasureIslandState | null {
    let best: TreasureIslandState | null = null;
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

  private nearestMerchant(p: PlayerState): MerchantShipState | null {
    let best: MerchantShipState | null = null;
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

  public triggerFeed(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.food < FEED_FOOD_COST) {
      this.setAlert(p, 'Not enough food! Collect supplies from your islands.', 'danger', 2.4);
      return;
    }
    p.food -= FEED_FOOD_COST;
    p.energy = clamp(p.energy + FEED_ENERGY_GAIN, 0, 100);
    this.setAlert(p, `Crew fed! Energy +${FEED_ENERGY_GAIN}%`, 'info', 2.0);
    this.events.push({ type: 'cheer', x: p.x, z: p.z, playerId });
  }

  public triggerDrink(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.drinks < DRINK_COST) {
      this.setAlert(p, 'Not enough rum! Collect more from your islands.', 'danger', 2.4);
      return;
    }
    p.drinks -= DRINK_COST;
    p.satisfaction = clamp(p.satisfaction + DRINK_SAT_GAIN, 0, 100);
    if (p.brawlIncapacitated > 0 && p.satisfaction >= 35) {
      p.brawlIncapacitated = 0;
      p.brawlTimer = 0;
    }
    this.setAlert(p, `Rum served! Mood +${DRINK_SAT_GAIN}%`, 'info', 2.0);
    this.events.push({ type: 'cheer', x: p.x, z: p.z, playerId });
  }

  public triggerRepairToggle(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    if (p.repairing) {
      p.repairing = false;
      this.setAlert(p, 'Repairs paused. Crew ready for action.', 'info', 1.8);
      return;
    }
    if (p.hp >= p.maxHp) {
      this.setAlert(p, 'Ship hull is already at full strength.', 'info', 1.8);
      return;
    }
    if (p.crew <= 1) {
      this.setAlert(p, 'Not enough crew available for repairs!', 'danger', 2.2);
      return;
    }
    p.repairing = true;
    this.setAlert(p, `Urgent hull repair started (${Math.min(REPAIR_CREW_ASSIGNED, p.crew - 1)} crew assigned).`, 'info', 2.4);
    this.events.push({ type: 'repair', x: p.x, z: p.z, playerId });
  }

  public triggerPrimary(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const rival = this.players[playerId === 0 ? 1 : 0];
    const hasHumanRival = this.playerCount === 2;
    const tcKey = playerId === 0 ? 'T' : 'P';

    // If currently raiding, primary reminds player how to retreat
    if (p.activeRaidIslandId !== null) {
      const retreatKey = playerId === 0 ? 'Q' : '/';
      this.setAlert(p, `Raid in progress! Press [${retreatKey}] to retreat.`, 'info', 2.0);
      return;
    }

    // 0. Check nearby Hidden Treasure Island dock -> guide to Trade/Collect key
    const treasureDock = this.nearestTreasureDock(p);
    if (treasureDock) {
      if (!treasureDock.looted) {
        this.setAlert(p, `Press [${tcKey}] to collect treasure from ${treasureDock.name}!`, 'info', 2.2);
      } else {
        this.setAlert(p, `${treasureDock.name} has already been looted.`, 'info', 2.0);
      }
      return;
    }

    // 1. Check nearby island dock
    const dock = this.nearestDock(p);
    if (dock) {
      if (dock.owner === playerId) {
        this.setAlert(p, `Friendly island! Press [${tcKey}] to collect supplies & reinforce garrison.`, 'info', 2.2);
        return;
      }

      if (dock.owner === -1 && dock.garrison === 0) {
        // Unoccupied neutral island -> immediate capture/colonization
        const leave = Math.min(COLONIZE_MIN_GARRISON, Math.max(1, p.crew - 2));
        if (p.crew <= 1) {
          this.setAlert(p, 'Not enough crew to colonize this island!', 'danger', 2.4);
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
        this.events.push({ type: 'territory_shift', x: dock.x, z: dock.z, owner: playerId, playerId });
        this.events.push({ type: 'coin', x: dock.dockX, z: dock.dockZ, playerId });
        this.setAlert(p, `${dock.name} colonized! (${leave} garrison stationed)`, 'info', 3.0);
        this.checkWinCondition();
        return;
      }

      // Enemy or guarded neutral island -> start Raid!
      if (dock.underRaidBy !== null && dock.underRaidBy !== playerId) {
        this.setAlert(p, 'Another raid is already underway on this island!', 'danger', 2.2);
        return;
      }
      if (this.getActiveCrew(p) <= 0) {
        this.setAlert(p, 'No active crew available to fight!', 'danger', 2.2);
        return;
      }
      dock.underRaidBy = playerId;
      dock.raidProgress = 0;
      dock.raidTickTimer = 0.75;
      dock.initialDefenders = Math.max(1, dock.garrison);
      dock.raidAttackerStartCrew = p.crew;
      p.activeRaidIslandId = dock.id;
      p.speed = 0;
      this.setAlert(p, `Raid started on ${dock.name}!`, 'info', 2.6);
      this.events.push({ type: 'cannon', x: p.x, z: p.z, tx: dock.x, tz: dock.z, playerId });

      if ((dock.owner === 0 || dock.owner === 1) && dock.owner !== playerId) {
        const defender = this.players[dock.owner];
        this.setAlert(defender, `ALERT! ${dock.name} is under raid!`, 'danger', 4.5);
        defender.shake = Math.max(defender.shake, 0.65);
        this.events.push({ type: 'alert', x: dock.x, z: dock.z, playerId: dock.owner });
      }
      return;
    }

    const cannonMult = this.hasArtifact(p, 'kraken_cannon') ? 1.35 : 1.0;

    // 2. Open-water Combat: prioritize locked-on target if in range, otherwise nearest valid enemy
    const engageShipOwner = (targetOwner: OwnerId, dist: number): boolean => {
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
              this.events.push({ type: 'cannon_hit', x: rival.x, z: rival.z, playerId: rival.id });
              this.setAlert(rival, `Hit by broadside fire! (-${dmg} Hull)`, 'danger', 2.2);
              if (rival.hp <= 0) {
                this.handleShipSunk(rival, p);
              }
            });
          } else {
            this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, 'info', 1.2);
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
            this.events.push({ type: 'cannon_hit', x: ai.x, z: ai.z, playerId: p.id });
            if (ai.hp <= 0) {
              this.handleAISunk(ai, p);
            }
          });
        } else {
          this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, 'info', 1.2);
        }
        return true;
      }
      return false;
    };

    // 2a. Locked-on target always takes priority when in range
    this.validateLockOn(p);
    const locked = this.getLockedTargetInfo(p);
    if (locked && locked.dist <= CANNON_RANGE) {
      if (engageShipOwner(locked.ownerId, locked.dist)) return;
    }

    // 2b. Otherwise, pick the single nearest valid enemy (rival ship, AI captain, or sea monster) in range
    type Candidate =
      | { kind: 'ship'; ownerId: OwnerId; dist: number }
      | { kind: 'monster'; monster: SeaMonsterState; dist: number };
    let bestTarget: Candidate | null = null;

    if (hasHumanRival) {
      const rd = dist2D(p.x, p.z, rival.x, rival.z);
      if (rd <= CANNON_RANGE) {
        bestTarget = { kind: 'ship', ownerId: rival.id, dist: rd };
      }
    }

    for (const ai of this.aiCaptains) {
      if (ai.respawnTimer > 0) continue;
      const d = dist2D(p.x, p.z, ai.x, ai.z);
      if (d <= CANNON_RANGE && (!bestTarget || d < bestTarget.dist)) {
        bestTarget = { kind: 'ship', ownerId: ai.ownerId, dist: d };
      }
    }

    for (const m of this.monsters) {
      if (m.hp <= 0) continue;
      const d = dist2D(p.x, p.z, m.x, m.z);
      if (d <= CANNON_RANGE + 4 && (!bestTarget || d < bestTarget.dist)) {
        bestTarget = { kind: 'monster', monster: m, dist: d };
      }
    }

    if (bestTarget) {
      if (bestTarget.kind === 'ship') {
        if (engageShipOwner(bestTarget.ownerId, bestTarget.dist)) return;
      } else {
        const m = bestTarget.monster;
        if (p.cannonCooldown <= 0) {
          this.fireBroadsideAtTarget(p, m.x, m.z, () => {
            const dmg = Math.round((28 + p.weaponsBonus * 4) * cannonMult);
            m.hp -= dmg;
            this.events.push({ type: 'cannon_hit', x: m.x, z: m.z, playerId });
            if (m.hp <= 0) {
              m.hp = 0;
              m.respawnTimer = 28;
              p.monstersDefeated++;
              p.food += 8;
              p.supplies += 20;
              p.gold += 35;
              this.events.push({ type: 'coin', x: m.x, z: m.z, playerId });
              this.setAlert(p, 'Sea monster defeated! +8 Food, +20 Supplies, +35 Gold', 'info', 3.0);
            }
          });
        } else {
          this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, 'info', 1.2);
        }
        return;
      }
    }

    // 3. If an enemy ship is nearby (within LOCK_ON_RANGE) but just outside cannon range, warn instead of firing into nowhere!
    const nearOutOfRangeAI = this.nearestAI(p.x, p.z, LOCK_ON_RANGE);
    const rivalNearOutOfRange =
      hasHumanRival && dist2D(p.x, p.z, rival.x, rival.z) <= LOCK_ON_RANGE ? rival : null;
    if (locked || nearOutOfRangeAI || rivalNearOutOfRange) {
      const targetName = locked
        ? locked.name
        : nearOutOfRangeAI
          ? nearOutOfRangeAI.name
          : rivalNearOutOfRange!.name;
      const lockKey = playerId === 0 ? 'G' : 'O';
      this.setAlert(p, `${targetName} is just outside cannon range — sail closer! ([${lockKey}] Lock)`, 'info', 1.8);
      return;
    }

    // 4. Open-sea warning shot / broadside practice only when no enemies are nearby
    if (p.cannonCooldown <= 0) {
      const sideX = p.x + Math.cos(p.yaw) * 14;
      const sideZ = p.z - Math.sin(p.yaw) * 14;
      p.cannonCooldown = PLAYER_WARNING_CANNON_COOLDOWN;
      p.cannonCooldownMax = PLAYER_WARNING_CANNON_COOLDOWN;
      p.shake = Math.max(p.shake, 0.35);
      this.events.push({ type: 'cannon', x: p.x, z: p.z, tx: sideX, tz: sideZ, playerId });
      this.events.push({ type: 'splash', x: sideX, z: sideZ, playerId });
    } else {
      this.setAlert(p, `Cannons reloading (${p.cannonCooldown.toFixed(1)}s)...`, 'info', 1.2);
    }
  }

  public triggerTradeCollect(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const rival = this.players[playerId === 0 ? 1 : 0];
    const hasHumanRival = this.playerCount === 2;

    if (p.activeRaidIslandId !== null) {
      const retreatKey = playerId === 0 ? 'Q' : '/';
      this.setAlert(p, `Cannot trade or collect during a raid! Press [${retreatKey}] to retreat.`, 'info', 2.0);
      return;
    }

    // 1. Claim Hidden Treasure Island dock
    const treasureDock = this.nearestTreasureDock(p);
    if (treasureDock) {
      if (!treasureDock.discovered) {
        treasureDock.discovered = true;
        treasureDock.discoveredBy = playerId;
      }
      if (treasureDock.looted) {
        this.setAlert(p, `${treasureDock.name} has already been looted.`, 'info', 2.2);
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
        if (treasureDock.artifactId === 'siren_hull') {
          p.maxHp += 40;
          p.hp = Math.min(p.maxHp, p.hp + 40);
        }
      }

      p.shake = Math.max(p.shake, 0.85);
      this.events.push({
        type: 'treasure_claim',
        x: treasureDock.dockX,
        z: treasureDock.dockZ,
        playerId,
        artifactId: treasureDock.artifactId,
        label: alreadyHasArt ? `+${goldGain} Gold Hoard!` : `+${art.name}`,
      });
      this.setAlert(
        p,
        alreadyHasArt
          ? `Treasure Hoard Claimed! (+${goldGain} Gold, +${TREASURE_REWARD_FOOD} Food, +${TREASURE_REWARD_DRINKS} Rum, +${TREASURE_REWARD_SUPPLIES} Supplies)`
          : `Artifact Claimed: ${art.name}! (+${goldGain} Gold, +${TREASURE_REWARD_FOOD} Food, +${TREASURE_REWARD_DRINKS} Rum, +${TREASURE_REWARD_SUPPLIES} Supplies)`,
        'info',
        4.6,
      );
      if (hasHumanRival) {
        this.setAlert(
          rival,
          `${p.name} claimed treasure from ${treasureDock.name}!`,
          'danger',
          3.6,
        );
      }
      return;
    }

    // 2. Collect resources & reinforce garrison at friendly island dock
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
        this.events.push({ type: 'coin', x: dock.dockX, z: dock.dockZ, playerId });
      }
      if (p.crew > 4 && dock.garrison < 14) {
        const send = Math.min(2, p.crew - 4);
        p.crew -= send;
        dock.garrison += send;
        this.setAlert(p, `${dock.name}: collected supplies & stationed +${send} garrison!`, 'info', 2.6);
      } else {
        this.setAlert(p, `${dock.name}: +${gotFood} Food, +${gotDrinks} Rum, +${gotSup} Supplies!`, 'info', 2.4);
      }
      return;
    }

    // 3. Peaceful Trade with nearby roaming Merchant Ship
    const merchant = this.nearestMerchant(p);
    if (merchant) {
      if (merchant.tradeCooldowns[playerId] > 0) {
        this.setAlert(
          p,
          `${merchant.name} is restocking — ready in ${Math.ceil(merchant.tradeCooldowns[playerId])}s`,
          'info',
          1.8,
        );
        return;
      }
      const deal = this.describeMerchantTrade(p, merchant);
      deal.execute();
      merchant.tradeCooldowns[playerId] = 6.5;
      p.tradesCompleted += 1;
      const mx = (p.x + merchant.x) * 0.5;
      const mz = (p.z + merchant.z) * 0.5;
      this.events.push({ type: 'trade', x: mx, z: mz, playerId, label: deal.floatLabel });
      this.setAlert(p, deal.alertText, 'info', 3.4);
      return;
    }

    // 4. Peaceful open-water Trade with rival player captain (2-player mode only)
    if (hasHumanRival && dist2D(p.x, p.z, rival.x, rival.z) <= TRADE_RANGE) {
      if (p.tradeCooldown > 0) {
        this.setAlert(p, `Trade ready in ${Math.ceil(p.tradeCooldown)}s...`, 'info', 1.6);
        return;
      }
      const deal = this.describeRivalTrade(p, rival);
      deal.execute();
      p.tradeCooldown = 8.0;
      rival.tradeCooldown = 8.0;
      p.tradesCompleted += 1;
      rival.tradesCompleted += 1;
      const mx = (p.x + rival.x) * 0.5;
      const mz = (p.z + rival.z) * 0.5;
      this.events.push({ type: 'trade', x: mx, z: mz, playerId: p.id, label: deal.initFloat });
      this.events.push({ type: 'trade', x: rival.x, z: rival.z, playerId: rival.id, label: deal.partnerFloat });
      this.setAlert(p, deal.initAlert, 'info', 3.4);
      this.setAlert(rival, deal.partnerAlert, 'info', 3.4);
      return;
    }

    // 5. Peaceful open-water Trade with nearby AI Captain
    const nearAI = this.nearestAI(p.x, p.z, TRADE_RANGE);
    if (nearAI) {
      if (p.tradeCooldown > 0) {
        this.setAlert(p, `Trade ready in ${Math.ceil(p.tradeCooldown)}s...`, 'info', 1.6);
        return;
      }
      p.gold += 20;
      p.supplies += 12;
      p.satisfaction = clamp(p.satisfaction + 10, 0, 100);
      nearAI.gold += 20;
      nearAI.supplies += 12;
      p.tradeCooldown = 8.0;
      nearAI.tradeCooldown = 8.0;
      p.tradesCompleted += 1;
      const mx = (p.x + nearAI.x) * 0.5;
      const mz = (p.z + nearAI.z) * 0.5;
      this.events.push({ type: 'trade', x: mx, z: mz, playerId: p.id, label: '+20 Gold, +12 Supplies' });
      this.setAlert(p, `Peaceful trade with ${nearAI.name}! +20 Gold, +12 Supplies, +10% Mood`, 'info', 3.2);
      return;
    }

    this.setAlert(p, 'Sail near a friendly dock, Treasure Island, Merchant, or Ship to trade or collect.', 'info', 2.2);
  }

  private describeMerchantTrade(
    p: PlayerState,
    m: MerchantShipState,
  ): { prompt: string; floatLabel: string; alertText: string; execute: () => void } {
    if (m.offerType === 'provisions') {
      if (p.gold >= 30) {
        return {
          prompt: 'Buy +12 Food & +10 Rum (30 Gold)',
          floatLabel: '+12 Food, +10 Rum',
          alertText: `Traded with ${m.name}: -30 Gold for +12 Food & +10 Rum!`,
          execute: () => {
            p.gold -= 30;
            p.food += 12;
            p.drinks += 10;
            p.satisfaction = clamp(p.satisfaction + 6, 0, 100);
          },
        };
      }
      if (p.supplies >= 15) {
        return {
          prompt: 'Sell 15 Supplies for +40 Gold',
          floatLabel: '+40 Gold',
          alertText: `Sold 15 Supplies to ${m.name} for +40 Gold!`,
          execute: () => {
            p.supplies -= 15;
            p.gold += 40;
          },
        };
      }
      return {
        prompt: 'Merchant Aid (+5 Food, +4 Rum, +15 Gold)',
        floatLabel: '+15 Gold, +5 Food',
        alertText: `${m.name} shared emergency rations: +5 Food, +4 Rum, +15 Gold!`,
        execute: () => {
          p.food += 5;
          p.drinks += 4;
          p.gold += 15;
        },
      };
    }

    if (m.offerType === 'shipwright') {
      if (p.gold >= 35) {
        return {
          prompt: 'Buy +25 Supplies & +25 Hull (35 Gold)',
          floatLabel: '+25 Supplies, +25 Hull',
          alertText: `Traded with ${m.name}: -35 Gold for +25 Supplies & +25 Hull!`,
          execute: () => {
            p.gold -= 35;
            p.supplies += 25;
            p.hp = Math.min(p.maxHp, p.hp + 25);
          },
        };
      }
      if (p.food >= 15) {
        return {
          prompt: 'Sell 15 Food for +35 Gold',
          floatLabel: '+35 Gold',
          alertText: `Sold 15 Food to ${m.name} for +35 Gold!`,
          execute: () => {
            p.food -= 15;
            p.gold += 35;
          },
        };
      }
      return {
        prompt: 'Shipwright Aid (+15 Supplies, +15 Hull, +20 Gold)',
        floatLabel: '+15 Supplies, +20 Gold',
        alertText: `${m.name} patched your hull: +15 Supplies, +15 Hull, +20 Gold!`,
        execute: () => {
          p.supplies += 15;
          p.hp = Math.min(p.maxHp, p.hp + 15);
          p.gold += 20;
        },
      };
    }

    if (m.offerType === 'rum_cargo') {
      if (p.gold >= 30) {
        return {
          prompt: 'Buy +12 Rum & +15% Mood (30 Gold)',
          floatLabel: '+12 Rum, +15% Mood',
          alertText: `Traded with ${m.name}: -30 Gold for +12 Rum & +15% Mood!`,
          execute: () => {
            p.gold -= 30;
            p.drinks += 12;
            p.satisfaction = clamp(p.satisfaction + 15, 0, 100);
          },
        };
      }
      if (p.food >= 15) {
        return {
          prompt: 'Sell 15 Food for +35 Gold',
          floatLabel: '+35 Gold',
          alertText: `Sold 15 Food to ${m.name} for +35 Gold!`,
          execute: () => {
            p.food -= 15;
            p.gold += 35;
          },
        };
      }
      return {
        prompt: 'Merchant Cheer (+6 Rum, +10% Mood, +15 Gold)',
        floatLabel: '+6 Rum, +15 Gold',
        alertText: `${m.name} gifted small casks: +6 Rum, +10% Mood, +15 Gold!`,
        execute: () => {
          p.drinks += 6;
          p.satisfaction = clamp(p.satisfaction + 10, 0, 100);
          p.gold += 15;
        },
      };
    }

    // gold_buyer: buys whichever surplus resource the captain has most of
    const maxRes = Math.max(p.food, p.drinks, p.supplies);
    if (maxRes >= 15) {
      if (p.food >= p.drinks && p.food >= p.supplies) {
        return {
          prompt: 'Sell 15 Food for +45 Gold',
          floatLabel: '+45 Gold',
          alertText: `Sold 15 Food to ${m.name} for +45 Gold & +8% Mood!`,
          execute: () => {
            p.food -= 15;
            p.gold += 45;
            p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
          },
        };
      }
      if (p.drinks >= p.supplies) {
        return {
          prompt: 'Sell 15 Rum for +45 Gold',
          floatLabel: '+45 Gold',
          alertText: `Sold 15 Rum to ${m.name} for +45 Gold & +8% Mood!`,
          execute: () => {
            p.drinks -= 15;
            p.gold += 45;
            p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
          },
        };
      }
      return {
        prompt: 'Sell 15 Supplies for +45 Gold',
        floatLabel: '+45 Gold',
        alertText: `Sold 15 Supplies to ${m.name} for +45 Gold & +8% Mood!`,
        execute: () => {
          p.supplies -= 15;
          p.gold += 45;
          p.satisfaction = clamp(p.satisfaction + 8, 0, 100);
        },
      };
    }

    return {
      prompt: 'Trade Charter (+5 Food, +4 Rum, +20 Gold)',
      floatLabel: '+20 Gold, +5 Food',
      alertText: `Signed trade charter with ${m.name}: +5 Food, +4 Rum, +20 Gold!`,
      execute: () => {
        p.food += 5;
        p.drinks += 4;
        p.gold += 20;
      },
    };
  }

  private describeRivalTrade(
    initiator: PlayerState,
    partner: PlayerState,
  ): {
    prompt: string;
    initFloat: string;
    partnerFloat: string;
    initAlert: string;
    partnerAlert: string;
    execute: () => void;
  } {
    if (initiator.food >= 12 && partner.drinks >= 10 && initiator.food >= partner.food + 6) {
      return {
        prompt: 'Trade (10 Food <-> 10 Rum, +20 Gold)',
        initFloat: '+10 Rum, +20 Gold',
        partnerFloat: '+10 Food, +20 Gold',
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
        },
      };
    }

    if (initiator.drinks >= 10 && partner.food >= 12 && initiator.drinks >= partner.drinks + 6) {
      return {
        prompt: 'Trade (10 Rum <-> 10 Food, +20 Gold)',
        initFloat: '+10 Food, +20 Gold',
        partnerFloat: '+10 Rum, +20 Gold',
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
        },
      };
    }

    if (initiator.supplies >= 15 && partner.gold >= 30 && initiator.supplies >= partner.supplies + 8) {
      return {
        prompt: 'Trade (12 Supplies <-> 30 Gold, +8 Food)',
        initFloat: '+30 Gold, +8 Food',
        partnerFloat: '+12 Supplies, +8 Food',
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
        },
      };
    }

    if (partner.supplies >= 15 && initiator.gold >= 30 && partner.supplies >= initiator.supplies + 8) {
      return {
        prompt: 'Trade (30 Gold <-> 12 Supplies, +8 Food)',
        initFloat: '+12 Supplies, +8 Food',
        partnerFloat: '+30 Gold, +8 Food',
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
        },
      };
    }

    return {
      prompt: 'Peaceful Trade Pact (+25 Gold, +15 Supplies)',
      initFloat: '+25 Gold, +15 Supplies',
      partnerFloat: '+25 Gold, +15 Supplies',
      initAlert: `Peaceful Trade Pact with ${partner.name}! +25 Gold, +15 Supplies, +12% Mood`,
      partnerAlert: `Peaceful Trade Pact with ${initiator.name}! +25 Gold, +15 Supplies, +12% Mood`,
      execute: () => {
        initiator.gold += 25;
        partner.gold += 25;
        initiator.supplies += 15;
        partner.supplies += 15;
        initiator.satisfaction = clamp(initiator.satisfaction + 12, 0, 100);
        partner.satisfaction = clamp(partner.satisfaction + 12, 0, 100);
      },
    };
  }

  public triggerSecondary(playerId: 0 | 1): void {
    if (this.screen !== 'playing') return;
    if (playerId === 1 && this.playerCount === 1) return;
    const p = this.players[playerId];
    const tcKey = playerId === 0 ? 'T' : 'P';

    // 1. Withdraw from active raid at any time!
    if (p.activeRaidIslandId !== null) {
      const isl = this.islands[p.activeRaidIslandId];
      if (isl && isl.underRaidBy === playerId) {
        isl.underRaidBy = null;
        isl.raidProgress = 0;
      }
      p.activeRaidIslandId = null;
      // Push ship slightly away from dock
      p.x += Math.cos(isl.dockAngle) * 5.0;
      p.z += Math.sin(isl.dockAngle) * 5.0;
      this.setAlert(p, 'Successfully retreated from the raid!', 'info', 2.6);
      if (isl && (isl.owner === 0 || isl.owner === 1) && isl.owner !== playerId) {
        this.setAlert(this.players[isl.owner], `Raiders retreated from ${isl.name}!`, 'info', 2.6);
      }
      return;
    }

    // 2. Speed Upgrade at friendly island dock
    const dock = this.nearestDock(p);
    if (dock && dock.owner === playerId) {
      if (p.speedLevel >= 4) {
        this.setAlert(p, 'Ship speed is already at max level (Lv.4)!', 'info', 2.2);
        return;
      }
      const cost = UPGRADE_BASE_COST * p.speedLevel;
      if (p.supplies < cost) {
        this.setAlert(p, `Speed upgrade requires ${cost} Supplies!`, 'danger', 2.4);
        return;
      }
      p.supplies -= cost;
      p.speedLevel += 1;
      p.maxHp += 15;
      p.hp = Math.min(p.maxHp, p.hp + 20);
      this.events.push({ type: 'coin', x: p.x, z: p.z, playerId });
      this.setAlert(p, `Ship speed upgraded to Level ${p.speedLevel}!`, 'info', 2.8);
      return;
    }

    // Helpful hint if near a trade partner
    const merchant = this.nearestMerchant(p);
    const rival = this.players[playerId === 0 ? 1 : 0];
    const nearAI = this.nearestAI(p.x, p.z, TRADE_RANGE);
    if (
      merchant ||
      nearAI ||
      (this.playerCount === 2 && dist2D(p.x, p.z, rival.x, rival.z) <= TRADE_RANGE)
    ) {
      this.setAlert(p, `Press [${tcKey}] to trade peacefully!`, 'info', 2.0);
      return;
    }

    this.setAlert(p, `Dock at a friendly island to upgrade speed, or press [${tcKey}] to trade/collect.`, 'info', 2.2);
  }

  private fireBroadsideAtTarget(p: PlayerState, tx: number, tz: number, onHit: () => void): void {
    p.cannonCooldown = PLAYER_CANNON_COOLDOWN;
    p.cannonCooldownMax = PLAYER_CANNON_COOLDOWN;
    p.energy = clamp(p.energy - 3.5, 0, 100);
    p.shake = Math.max(p.shake, 0.45);
    this.events.push({ type: 'cannon', x: p.x, z: p.z, tx, tz, playerId: p.id });
    onHit();
  }

  private resolveBoarding(attacker: PlayerState, defender: PlayerState): void {
    attacker.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    defender.boardingCooldown = SHIP_BOARDING_COOLDOWN;

    const atkPower = this.getPlayerCombatPower(attacker);
    const defPower = this.getPlayerCombatPower(defender);

    attacker.energy = clamp(attacker.energy - 10, 0, 100);
    defender.energy = clamp(defender.energy - 8, 0, 100);
    attacker.shake = 0.85;
    defender.shake = 0.85;
    this.events.push({ type: 'brawl', x: (attacker.x + defender.x) * 0.5, z: (attacker.z + defender.z) * 0.5 });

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

      this.events.push({ type: 'coin', x: attacker.x, z: attacker.z, playerId: attacker.id });
      this.setAlert(attacker, `Boarding victory! +${captured} prisoners recruited, +${lootFood} Food!`, 'info', 3.2);
      this.setAlert(defender, `Lost boarding action! -${captured} crew captured!`, 'danger', 3.2);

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
      this.events.push({ type: 'coin', x: defender.x, z: defender.z, playerId: defender.id });
      this.setAlert(defender, `Repelled boarding action! +${captured} prisoners recruited!`, 'info', 3.2);
      this.setAlert(attacker, `Boarding failed! -${captured} crew captured!`, 'danger', 3.2);
      if (attacker.crew <= 0) {
        this.handleTotalCrewLoss(attacker);
      }
    }
  }

  public spawnSinkingShip(ownerId: OwnerId, x: number, z: number, yaw: number, scale = 1.3): void {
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
      splashTimer: 0.12,
    });
    this.events.push({ type: 'splash', x, z });
  }

  private dismissOwnerEscorts(ownerId: OwnerId): void {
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
      this.events.push({ type: 'splash', x: this.players[ownerId].x, z: this.players[ownerId].z, playerId: ownerId });
    }
  }

  private getCaptainCrewCount(ownerId: OwnerId): number {
    if (ownerId === 0 || ownerId === 1) return this.players[ownerId].crew;
    const ai = this.aiCaptains[ownerId - 2];
    return ai ? ai.crew : 0;
  }

  private startPlayerSinking(
    victim: PlayerState,
    respawnX: number,
    respawnZ: number,
    pendingHp: number,
    pendingCrew: number,
    resetStats: boolean,
  ): void {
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
    // Dismiss/sink victim's escort ship when main ship goes down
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
      resetStats,
    };
    this.events.push({ type: 'splash', x: victim.x, z: victim.z, playerId: victim.id });
  }

  private updateSinkingShips(dt: number): void {
    for (let i = this.sinkingShips.length - 1; i >= 0; i--) {
      const s = this.sinkingShips[i];
      s.elapsed += dt;
      s.splashTimer -= dt;
      if (s.splashTimer <= 0 && s.elapsed < s.duration * 0.9) {
        s.splashTimer = 0.28;
        this.events.push({ type: 'splash', x: s.x, z: s.z });
      }
      if (s.elapsed >= s.duration) {
        this.sinkingShips.splice(i, 1);
      }
    }
  }

  private handleShipSunk(victim: PlayerState, attacker: PlayerState): void {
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
      victim.id === 0 ? 4 : -4,
    );
    this.startPlayerSinking(
      victim,
      respawn.x,
      respawn.z,
      Math.floor(victim.maxHp * 0.65),
      remainingCrew,
      false,
    );
    this.setAlert(
      victim,
      respawn.islandName
        ? `Your ship is sinking! Regrouping at ${respawn.islandName}...`
        : 'Your ship is sinking! Returning to home waters...',
      'danger',
      3.5,
    );
    this.setAlert(attacker, `Rival ship sunk! +${captured} prisoners, +20 Supplies`, 'info', 3.5);
  }

  private handleTotalCrewLoss(victim: PlayerState): void {
    if (victim.sinking) return;
    const respawn = this.findRespawnLocation(
      victim.id,
      victim.x,
      victim.z,
      PLAYER_START_X[victim.id],
      victim.id === 0 ? 6 : -6,
    );

    this.startPlayerSinking(victim, respawn.x, respawn.z, 70, 4, true);

    const other = this.players[victim.id === 0 ? 1 : 0];
    this.setAlert(
      victim,
      respawn.islandName
        ? `Ship crew defeated — sinking! Regrouping at ${respawn.islandName} with an emergency crew.`
        : 'Ship crew defeated — sinking! Returning with a small emergency crew.',
      'danger',
      4.4,
    );
    if (this.playerCount === 2) {
      this.setAlert(
        other,
        `${victim.name}'s ship is going down! Their islands remain defended until raided.`,
        'info',
        3.8,
      );
    }
    this.events.push({ type: 'alert', x: victim.x, z: victim.z, playerId: victim.id });
    this.checkWinCondition();
  }

  private nearestAI(x: number, z: number, maxRange: number, excludeOwnerId = -99): AICaptainState | null {
    let best: AICaptainState | null = null;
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

  private captureShipForOwner(
    captorOwnerId: OwnerId,
    victimName: string,
    x: number,
    z: number,
    yaw: number,
    captorSpeed: number,
    waveHeave: number,
    wavePitch: number,
    waveRoll: number,
    captorPlayerId?: 0 | 1,
  ): boolean {
    // Only captains with >= ESCORT_CREW_THRESHOLD (25+) crew can take 1 raided ship as an escort
    if (this.getCaptainCrewCount(captorOwnerId) < ESCORT_CREW_THRESHOLD) return false;
    const existing = this.getEscortsByOwner(captorOwnerId);
    if (existing.length >= MAX_ESCORT_SHIPS) return false;

    const usedSlots = new Set(existing.map((e) => e.formationSlot));
    let slot = 0;
    while (usedSlots.has(slot) && slot < MAX_ESCORT_SHIPS) slot++;

    const shortName = victimName.replace(/^(Capt\.|Captain)\s*/i, '');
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
      waveRoll,
    });

    this.events.push({
      type: 'capture',
      x,
      z,
      owner: captorOwnerId,
      playerId: captorPlayerId,
      label: captorPlayerId !== undefined ? `Escort Claimed! (${shortName})` : undefined,
    });
    return true;
  }

  private captureEnemyShip(captor: PlayerState, ai: AICaptainState): boolean {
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
      captor.id,
    );
  }

  private capturePlayerShipForAI(ai: AICaptainState, victim: PlayerState): boolean {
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
      victim.waveRoll,
    );
  }

  private clearLockOnTarget(ownerId: OwnerId): void {
    for (let i = 0; i < this.playerCount; i++) {
      if (this.players[i].lockedTargetOwnerId === ownerId) {
        this.players[i].lockedTargetOwnerId = null;
      }
    }
  }

  private resolvePlayerVsAIBoarding(p: PlayerState, ai: AICaptainState): void {
    if (p.sinking) return;
    p.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    ai.boardingCooldown = SHIP_BOARDING_COOLDOWN;

    const pPower = this.getPlayerCombatPower(p);
    const aiPower = this.getAICombatPower(ai);

    p.energy = clamp(p.energy - 9, 0, 100);
    ai.energy = clamp(ai.energy - 9, 0, 100);
    p.shake = 0.8;
    this.events.push({ type: 'brawl', x: (p.x + ai.x) * 0.5, z: (p.z + ai.z) * 0.5 });

    if (pPower >= aiPower) {
      const captured = Math.min(4, Math.max(1, Math.ceil(ai.crew * 0.35)));
      ai.crew = Math.max(0, ai.crew - captured);
      ai.hp = Math.max(0, ai.hp - 22);
      p.crew += captured;
      p.prisonersCaptured += captured;
      p.gold += 30;
      p.supplies += 15;
      this.events.push({ type: 'coin', x: p.x, z: p.z, playerId: p.id });

      // Defeat enemy ship if their crew is broken or hull is crippled in the close raid
      if (ai.crew <= 2 || ai.hp <= ai.maxHp * 0.45) {
        const tookShip = this.captureEnemyShip(p, ai);
        this.handleAITotalCrewLoss(ai, tookShip);
        if (tookShip) {
          this.setAlert(
            p,
            `Claimed ${ai.name}'s ship as your Escort (+${captured} crew, +30 Gold)!`,
            'info',
            4.0,
          );
        } else if (this.getPlayerEscorts(p.id).length >= MAX_ESCORT_SHIPS) {
          this.setAlert(
            p,
            `Sunk ${ai.name}! Escort slot full (1/1) — +${captured} crew, +30 Gold!`,
            'info',
            3.4,
          );
        } else {
          this.setAlert(
            p,
            `Sunk ${ai.name}! +${captured} crew, +30 Gold (Need ${ESCORT_CREW_THRESHOLD}+ crew to claim an escort)`,
            'info',
            3.6,
          );
        }
      } else {
        this.setAlert(p, `Boarded ${ai.name}! +${captured} prisoners joined your crew, +30 Gold!`, 'info', 3.2);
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
        tookShip
          ? `${ai.name} won the boarding and claimed an escort! (-${captured} crew)`
          : `${ai.name} won the boarding! -${captured} crew captured!`,
        'danger',
        3.6,
      );
      if (p.crew <= 0 || p.hp <= 0) {
        this.handleTotalCrewLoss(p);
      }
    }
  }

  private resolveAIVsAIBoarding(attacker: AICaptainState, defender: AICaptainState): void {
    attacker.boardingCooldown = SHIP_BOARDING_COOLDOWN;
    defender.boardingCooldown = SHIP_BOARDING_COOLDOWN;

    const atkPower = this.getAICombatPower(attacker);
    const defPower = this.getAICombatPower(defender);

    attacker.energy = clamp(attacker.energy - 8, 0, 100);
    defender.energy = clamp(defender.energy - 8, 0, 100);
    this.events.push({ type: 'brawl', x: (attacker.x + defender.x) * 0.5, z: (attacker.z + defender.z) * 0.5 });

    if (atkPower >= defPower) {
      const captured = Math.min(4, Math.max(1, Math.ceil(defender.crew * 0.3)));
      defender.crew = Math.max(0, defender.crew - captured);
      defender.hp = Math.max(0, defender.hp - 22);
      attacker.crew = Math.min(attacker.maxCrew, attacker.crew + captured);
      attacker.gold += 25;
      attacker.supplies += 10;
      this.events.push({ type: 'coin', x: attacker.x, z: attacker.z });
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
          defender.waveRoll,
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
      this.events.push({ type: 'coin', x: defender.x, z: defender.z });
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
          attacker.waveRoll,
        );
        this.handleAITotalCrewLoss(attacker, tookShip);
      }
    }
  }

  private handleAISunk(ai: AICaptainState, attacker: PlayerState | null, capturedByAI = false): void {
    const captured = Math.min(3, Math.max(1, Math.ceil(ai.crew * 0.25)));
    let tookShip = capturedByAI;
    if (attacker) {
      attacker.crew += captured;
      attacker.prisonersCaptured += captured;
      attacker.gold += 45;
      attacker.supplies += 22;
      tookShip = this.captureEnemyShip(attacker, ai);
      this.events.push({ type: 'coin', x: ai.x, z: ai.z, playerId: attacker.id });
      if (tookShip) {
        this.setAlert(
          attacker,
          `Claimed ${ai.name}'s ship as your Escort (+${captured} crew, +45 Gold)!`,
          'info',
          4.0,
        );
      } else {
        this.setAlert(attacker, `Sunk ${ai.name}! +${captured} prisoners, +45 Gold, +22 Supplies!`, 'info', 3.4);
      }
    }
    // Dismiss any escort this AI owned so it sinks cleanly too
    this.dismissOwnerEscorts(ai.ownerId);
    // Play sinking animation if the ship was not claimed as an escort
    if (!tookShip) {
      this.spawnSinkingShip(ai.ownerId, ai.x, ai.z, ai.yaw, 1.3);
    } else {
      this.events.push({ type: 'splash', x: ai.x, z: ai.z });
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
    ai.respawnTimer = 16.0;
    ai.hp = 0;
    ai.speed = 0;
  }

  private handleAITotalCrewLoss(ai: AICaptainState, capturedAsEscort = false): void {
    // Cancel any active raid, dismiss AI's escort, and sink AI ship if not claimed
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
    ai.respawnTimer = 16.0;
    ai.hp = 0;
    ai.crew = 0;
    ai.speed = 0;
  }

  private fireAIBroadsideAtOwner(ai: AICaptainState, targetOwnerId: OwnerId, tx: number, tz: number): void {
    ai.cannonCooldown = Math.max(3.8, 5.4 - ai.skill * 0.9);
    ai.energy = clamp(ai.energy - 2.5, 0, 100);
    this.events.push({ type: 'cannon', x: ai.x, z: ai.z, tx, tz });
    const dmg = Math.round((11 + ai.weaponsBonus * 3) * (0.8 + ai.skill * 0.25));
    if (targetOwnerId === 0 || targetOwnerId === 1) {
      const tp = this.players[targetOwnerId];
      if (tp.sinking) return;
      tp.hp = Math.max(0, tp.hp - dmg);
      tp.shake = Math.max(tp.shake, 0.55);
      this.events.push({ type: 'cannon_hit', x: tp.x, z: tp.z, playerId: tp.id });
      this.setAlert(tp, `${ai.name} fired broadside! (-${dmg} Hull)`, 'danger', 2.2);
      if (tp.hp <= 0) {
        const tookShip = this.capturePlayerShipForAI(ai, tp);
        const respawn = this.findRespawnLocation(
          tp.id,
          tp.x,
          tp.z,
          PLAYER_START_X[tp.id],
          tp.id === 0 ? 4 : -4,
        );
        this.startPlayerSinking(
          tp,
          respawn.x,
          respawn.z,
          Math.floor(tp.maxHp * 0.65),
          Math.max(2, tp.crew - 1),
          false,
        );
        const captureNote = tookShip ? ` ${ai.name} claimed an escort!` : '';
        this.setAlert(
          tp,
          respawn.islandName
            ? `Sunk by ${ai.name}! Regrouping at ${respawn.islandName}...${captureNote}`
            : `Sunk by ${ai.name}! Returning to base...${captureNote}`,
          'danger',
          3.8,
        );
      }
    } else {
      const otherAI = this.aiCaptains[targetOwnerId - 2];
      if (otherAI && otherAI.respawnTimer <= 0) {
        otherAI.hp = Math.max(0, otherAI.hp - dmg);
        this.events.push({ type: 'cannon_hit', x: otherAI.x, z: otherAI.z });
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
            otherAI.waveRoll,
          );
          this.handleAISunk(otherAI, null, tookShip);
          ai.crew = Math.min(ai.maxCrew, ai.crew + 2);
          ai.gold += 35;
          ai.supplies += 15;
        }
      }
    }
  }

  private tryAIOpportunisticCombat(ai: AICaptainState): void {
    if (ai.cannonCooldown > 0 && ai.boardingCooldown > 0) return;
    const aiPower = this.getAICombatPower(ai);

    // Check nearby enemy ships (both other AI captains and active players)
    let closestOwner: OwnerId = -1;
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

  private updateAICaptain(ai: AICaptainState, dt: number): void {
    if (ai.respawnTimer > 0) {
      ai.respawnTimer -= dt;
      if (ai.respawnTimer <= 0) {
        ai.respawnTimer = 0;
        const respawn = this.findRespawnLocation(ai.ownerId, ai.x, ai.z, ai.homeX, ai.homeZ);
        ai.x = respawn.x;
        ai.z = respawn.z;
        ai.hp = Math.round(ai.maxHp * 0.85);
        ai.crew = ai.tier === 'weak' ? 6 : ai.tier === 'average' ? 9 : 12;
        ai.energy = 85;
        ai.satisfaction = 82;
        ai.targetType = 'explore';
        ai.decisionTimer = 0.5;
      }
      return;
    }

    ai.cannonCooldown = Math.max(0, ai.cannonCooldown - dt);
    ai.boardingCooldown = Math.max(0, ai.boardingCooldown - dt);
    ai.tradeCooldown = Math.max(0, ai.tradeCooldown - dt);

    // Self-maintenance (eat/drink/passive hull patch — slightly faster drain)
    ai.energy = clamp(ai.energy - dt * 0.44, 20, 100);
    ai.satisfaction = clamp(ai.satisfaction - dt * 0.30, 15, 100);
    if (ai.energy < 55 && ai.food >= 10) {
      ai.food -= 10;
      ai.energy = clamp(ai.energy + 30, 0, 100);
    }
    if (ai.satisfaction < 60 && ai.drinks >= 8) {
      ai.drinks -= 8;
      ai.satisfaction = clamp(ai.satisfaction + 30, 0, 100);
    }
    if (ai.hp < ai.maxHp && ai.activeRaidIslandId === null && ai.targetType === 'retreat') {
      ai.hp = Math.min(ai.maxHp, ai.hp + dt * 4.5);
    }

    // Storm & wave sampling for AI ship (mildly damages hull health & crew mood inside storms)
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

    // While actively raiding an island, check if outmatched and retreat if needed
    if (ai.activeRaidIslandId !== null) {
      const isl = this.islands[ai.activeRaidIslandId];
      if (!isl || isl.underRaidBy !== ai.ownerId) {
        ai.activeRaidIslandId = null;
      } else {
        const aiPow = this.getAICombatPower(ai);
        const defPow = this.getIslandDefensePower(isl, ai.ownerId);
        if (ai.crew <= 3 && aiPow < defPow * 0.85) {
          // Smart AI retreats when outmatched!
          isl.underRaidBy = null;
          isl.raidProgress = 0;
          ai.activeRaidIslandId = null;
          ai.x += Math.cos(isl.dockAngle) * 6.0;
          ai.z += Math.sin(isl.dockAngle) * 6.0;
          ai.targetType = 'retreat';
          ai.targetX = ai.homeX;
          ai.targetZ = ai.homeZ;
          ai.decisionTimer = 2.6;
        } else {
          ai.speed = 0;
          return;
        }
      }
    }

    // Tactical Decision Making
    ai.decisionTimer -= dt;
    if (ai.decisionTimer <= 0) {
      ai.decisionTimer = clamp(2.1 - ai.skill * 0.65, 0.9, 1.9) + Math.random() * 0.5;
      this.chooseAITarget(ai);
    }

    // Execute opportunistic combat or trade when in range of target
    if (ai.targetType === 'ship') {
      const targetPos = this.getShipTargetInfo(ai.targetId);
      if (!targetPos || targetPos.crew <= 0) {
        ai.targetType = 'explore';
        ai.decisionTimer = 0.2;
      } else {
        ai.targetX = targetPos.x;
        ai.targetZ = targetPos.z;
        const d = dist2D(ai.x, ai.z, targetPos.x, targetPos.z);
        const aiPow = this.getAICombatPower(ai);

        // Retreat if suddenly heavily outmatched
        if (ai.hp < ai.maxHp * 0.28 || targetPos.power > aiPow * 1.38) {
          ai.targetType = 'retreat';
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
    } else if (ai.targetType === 'merchant') {
      const ms = this.merchants[ai.targetId];
      if (!ms) {
        ai.targetType = 'explore';
      } else {
        ai.targetX = ms.x;
        ai.targetZ = ms.z;
        if (dist2D(ai.x, ai.z, ms.x, ms.z) <= MERCHANT_TRADE_RANGE && ai.tradeCooldown <= 0) {
          ai.tradeCooldown = 14.0;
          ai.food += 18;
          ai.drinks += 14;
          ai.hp = Math.min(ai.maxHp, ai.hp + 20);
          ai.gold += 15;
          this.events.push({ type: 'coin', x: ai.x, z: ai.z });
          ai.targetType = 'explore';
          ai.decisionTimer = 0.6;
        }
      }
    } else if (ai.targetType === 'island') {
      const isl = this.islands[ai.targetId];
      if (!isl) {
        ai.targetType = 'explore';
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
            // Recruit local sailor if island had good stores, or balance ship/garrison crew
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
            // If this island is currently under raid, linger to reinforce defense; otherwise move on
            if (isl.underRaidBy === null) {
              ai.targetType = 'explore';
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
              this.events.push({ type: 'territory_shift', x: isl.x, z: isl.z, owner: ai.ownerId });
              this.checkWinCondition();
            }
            ai.targetType = 'explore';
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
              this.events.push({ type: 'cannon', x: ai.x, z: ai.z, tx: isl.x, tz: isl.z });
              if (isl.owner === 0 || isl.owner === 1) {
                const defP = this.players[isl.owner];
                this.setAlert(defP, `ALERT! ${ai.name} is raiding ${isl.name}!`, 'danger', 4.5);
                defP.shake = Math.max(defP.shake, 0.65);
                this.events.push({ type: 'alert', x: isl.x, z: isl.z, playerId: isl.owner });
              }
              return;
            } else {
              ai.targetType = 'explore';
              ai.decisionTimer = 0.4;
            }
          }
        }
      }
    }

    // Opportunistic sea combat against any passing rival ship (AI or player)
    if (ai.targetType !== 'ship' && ai.targetType !== 'retreat' && ai.activeRaidIslandId === null) {
      this.tryAIOpportunisticCombat(ai);
    }

    // Steer toward (targetX, targetZ)
    const dx = ai.targetX - ai.x;
    const dz = ai.targetZ - ai.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 10 && (ai.targetType === 'explore' || ai.targetType === 'retreat')) {
      ai.decisionTimer = 0;
    }

    const desiredYaw = Math.atan2(-dx, -dz);
    const diff = normalizeAngle(desiredYaw - ai.yaw);
    const maxTurn = SHIP_TURN_SPEED * (0.8 + ai.skill * 0.2) * (1 - storm.intensity * 0.22);
    const targetTurn = clamp(diff * 2.2, -maxTurn, maxTurn);
    const turnLerp = Math.max(2.6, 9.5 - storm.intensity * 6.0);
    ai.turnVel += (targetTurn - ai.turnVel) * Math.min(1, dt * turnLerp);
    ai.yaw = normalizeAngle(ai.yaw + ai.turnVel * dt);

    const levelMult = 1 + (ai.speedLevel - 1) * 0.14;
    const baseSpd = SHIP_BASE_SPEED * (0.68 + ai.skill * 0.16) * levelMult;
    const fx = -Math.sin(ai.yaw);
    const fz = -Math.cos(ai.yaw);
    const windMag = Math.hypot(storm.windX, storm.windZ);
    const align = windMag > 0.01 ? (fx * storm.windX + fz * storm.windZ) / windMag : 0;
    const stormSpd =
      storm.intensity > 0.08
        ? 1 + (align >= 0 ? align * STORM_TAILWIND_BONUS : align * STORM_HEADWIND_PENALTY) * storm.intensity
        : 1;
    const targetSpd = baseSpd * stormSpd * (Math.abs(diff) > 1.3 ? 0.55 : 1.0);
    ai.speed += (targetSpd - ai.speed) * Math.min(1, dt * 3.5);

    const driftX = storm.windX * 0.55 + Math.cos(this.swellAngle) * this.swellIntensity * 2.0;
    const driftZ = storm.windZ * 0.55 + Math.sin(this.swellAngle) * this.swellIntensity * 2.0;
    ai.x = clamp(ai.x + (fx * ai.speed + driftX) * dt, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14);
    ai.z = clamp(ai.z + (fz * ai.speed + driftZ) * dt, -WORLD_HALF_SIZE + 14, WORLD_HALF_SIZE - 14);

    // Island solid collision push-out
    for (const isl of this.islands) {
      const ix = ai.x - isl.x;
      const iz = ai.z - isl.z;
      const d = Math.hypot(ix, iz);
      const minD = isl.radius + 3.0;
      if (d < minD && d > 0.001) {
        ai.x = isl.x + (ix / d) * minD;
        ai.z = isl.z + (iz / d) * minD;
      }
    }
    for (const ti of this.treasureIslands) {
      const ix = ai.x - ti.x;
      const iz = ai.z - ti.z;
      const d = Math.hypot(ix, iz);
      const minD = ti.radius + 2.8;
      if (d < minD && d > 0.001) {
        ai.x = ti.x + (ix / d) * minD;
        ai.z = ti.z + (iz / d) * minD;
      }
    }
  }

  private getShipTargetInfo(ownerId: OwnerId): { x: number; z: number; crew: number; power: number } | null {
    if (ownerId === 0 || ownerId === 1) {
      if (ownerId === 1 && this.playerCount === 1) return null;
      const p = this.players[ownerId];
      return { x: p.x, z: p.z, crew: p.crew, power: this.getPlayerCombatPower(p) };
    }
    const ai = this.aiCaptains[ownerId - 2];
    if (!ai || ai.respawnTimer > 0) return null;
    return { x: ai.x, z: ai.z, crew: ai.crew, power: this.getAICombatPower(ai) };
  }

  private chooseAITarget(ai: AICaptainState): void {
    const aiPower = this.getAICombatPower(ai);

    // 1. Retreat if heavily damaged or very low crew
    if (ai.hp < ai.maxHp * 0.30 || ai.crew <= 3) {
      ai.targetType = 'retreat';
      let bestOwned: IslandState | null = null;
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
        ai.targetType = 'island';
        ai.targetId = bestOwned.id;
        ai.targetX = bestOwned.dockX;
        ai.targetZ = bestOwned.dockZ;
      } else {
        ai.targetX = ai.homeX;
        ai.targetZ = ai.homeZ;
      }
      return;
    }

    // 2. Rush to defend an owned island currently under raid!
    let raidedOwned: IslandState | null = null;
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
      ai.targetType = 'island';
      ai.targetId = raidedOwned.id;
      ai.targetX = raidedOwned.dockX;
      ai.targetZ = raidedOwned.dockZ;
      return;
    }

    // 3. Trade with nearby merchant if low on supplies/HP
    if (ai.tradeCooldown <= 0 && (ai.hp < ai.maxHp * 0.68 || ai.food < 18 || ai.drinks < 12)) {
      let bestM: MerchantShipState | null = null;
      let bestMD = 115;
      for (const ms of this.merchants) {
        const d = dist2D(ai.x, ai.z, ms.x, ms.z);
        if (d < bestMD) {
          bestMD = d;
          bestM = ms;
        }
      }
      if (bestM) {
        ai.targetType = 'merchant';
        ai.targetId = bestM.id;
        ai.targetX = bestM.x;
        ai.targetZ = bestM.z;
        return;
      }
    }

    // 4. Actively hunt rival ships (both other AI captains AND active players) when having a power edge
    const huntRange = ai.tier === 'strong' ? 195 : ai.tier === 'average' ? 155 : 110;
    const powerRatioNeeded = ai.tier === 'strong' ? 0.90 : ai.tier === 'average' ? 1.0 : 1.12;
    let bestShipOwner: OwnerId = -1;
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
        ai.targetType = 'ship';
        ai.targetId = bestShipOwner;
        ai.targetX = info.x;
        ai.targetZ = info.z;
        return;
      }
    }

    // 5. Colonize neutral islands, actively raid rival islands (AI & player), or collect/reinforce own islands
    const raidRatioNeeded = ai.tier === 'strong' ? 1.0 : ai.tier === 'average' ? 1.06 : 1.15;
    let bestIsl: IslandState | null = null;
    let bestIslScore = Infinity;
    for (const isl of this.islands) {
      if (isl.underRaidBy !== null) continue;
      const d = dist2D(ai.x, ai.z, isl.dockX, isl.dockZ);
      if (isl.owner === -1 && isl.garrison === 0 && ai.crew >= 4) {
        const sc = d * 0.80;
        if (sc < bestIslScore) {
          bestIslScore = sc;
          bestIsl = isl;
        }
      } else if (isl.owner !== ai.ownerId) {
        const defPow = this.getIslandDefensePower(isl, ai.ownerId);
        if (aiPower > defPow * raidRatioNeeded) {
          // Prioritize rival-owned islands (other AI or players) slightly over guarded neutrals
          const sc = (isl.owner !== -1 ? d * 0.82 : d * 0.92) + isl.garrison * 6;
          if (sc < bestIslScore) {
            bestIslScore = sc;
            bestIsl = isl;
          }
        }
      } else if (isl.owner === ai.ownerId && (isl.storedFood + isl.storedSupplies >= 30 || (ai.crew < 8 && isl.garrison > 3))) {
        const sc = d * 0.95;
        if (sc < bestIslScore) {
          bestIslScore = sc;
          bestIsl = isl;
        }
      }
    }
    if (bestIsl) {
      ai.targetType = 'island';
      ai.targetId = bestIsl.id;
      ai.targetX = bestIsl.dockX;
      ai.targetZ = bestIsl.dockZ;
      return;
    }

    // 6. Explore random open-ocean waypoint
    ai.targetType = 'explore';
    ai.targetId = -1;
    ai.targetX = (Math.random() - 0.5) * (WORLD_HALF_SIZE * 1.5);
    ai.targetZ = (Math.random() - 0.5) * (WORLD_HALF_SIZE * 1.5);
  }

  private updateEscorts(dt: number): void {
    const formationOffsets: Array<{ side: number; back: number }> = [
      { side: -8.5, back: 8.5 },
      { side: 8.5, back: 8.5 },
      { side: -13.0, back: 13.5 },
      { side: 13.0, back: 13.5 },
    ];
    const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];

    for (const esc of this.escorts) {
      if (esc.hp <= 0) continue;
      const isPlayerOwner = esc.ownerId === 0 || esc.ownerId === 1;
      const playerOwner = isPlayerOwner ? this.players[esc.ownerId as 0 | 1] : null;
      const aiOwner = !isPlayerOwner ? this.aiCaptains[esc.ownerId - 2] : null;
      if (!playerOwner && !aiOwner) continue;
      const ownerActive = playerOwner !== null || (aiOwner !== null && aiOwner.respawnTimer <= 0);

      esc.cannonCooldown = Math.max(0, esc.cannonCooldown - dt);

      const storm = this.sampleStormAt(esc.x, esc.z);
      if (storm.intensity > 0.12) {
        esc.hp = Math.max(12, esc.hp - dt * STORM_HULL_DPS * 0.7 * storm.intensity * diffCfg.stormStrengthMult);
      } else if (esc.hp < esc.maxHp) {
        // Slow passive hull mend when sailing in calm waters
        esc.hp = Math.min(esc.maxHp, esc.hp + dt * 1.2);
      }

      const wave = this.computeWaveMotion(esc.x, esc.z, esc.yaw, storm.intensity, esc.id * 1.3 + 2.0);
      esc.waveHeave = wave.heave;
      esc.wavePitch = wave.pitch;
      esc.waveRoll = wave.roll;

      if (ownerActive) {
        const ownerX = playerOwner ? playerOwner.x : aiOwner!.x;
        const ownerZ = playerOwner ? playerOwner.z : aiOwner!.z;
        const ownerYaw = playerOwner ? playerOwner.yaw : aiOwner!.yaw;
        const ownerSpeed = playerOwner ? playerOwner.speed : aiOwner!.speed;

        // Compute formation slot position relative to owner's heading
        const slot = formationOffsets[esc.formationSlot % formationOffsets.length];
        const fx = -Math.sin(ownerYaw);
        const fz = -Math.cos(ownerYaw);
        const rx = Math.cos(ownerYaw);
        const rz = -Math.sin(ownerYaw);

        const goalX = clamp(
          ownerX - fx * slot.back + rx * slot.side,
          -WORLD_HALF_SIZE + 14,
          WORLD_HALF_SIZE - 14,
        );
        const goalZ = clamp(
          ownerZ - fz * slot.back + rz * slot.side,
          -WORLD_HALF_SIZE + 14,
          WORLD_HALF_SIZE - 14,
        );

        const dx = goalX - esc.x;
        const dz = goalZ - esc.z;
        const dist = Math.hypot(dx, dz);

        if (dist > 2.2) {
          const desiredYaw = Math.atan2(-dx, -dz);
          const diff = normalizeAngle(desiredYaw - esc.yaw);
          esc.yaw = normalizeAngle(esc.yaw + clamp(diff * 3.0, -SHIP_TURN_SPEED * 1.25, SHIP_TURN_SPEED * 1.25) * dt);

          const maxCatchup = Math.max(SHIP_BASE_SPEED * 1.15, Math.abs(ownerSpeed) * 1.18 + 3.5);
          const targetSpd = dist > 14 ? maxCatchup : Math.min(maxCatchup, dist * 1.15 + Math.abs(ownerSpeed) * 0.55);
          esc.speed += (targetSpd - esc.speed) * Math.min(1, dt * 4.5);
        } else {
          // Match owner's heading when settled in formation
          const diff = normalizeAngle(ownerYaw - esc.yaw);
          esc.yaw = normalizeAngle(esc.yaw + clamp(diff * 2.5, -SHIP_TURN_SPEED, SHIP_TURN_SPEED) * dt);
          esc.speed += (Math.max(0, ownerSpeed * 0.9) - esc.speed) * Math.min(1, dt * 4.0);
        }

        const efx = -Math.sin(esc.yaw);
        const efz = -Math.cos(esc.yaw);
        esc.x = clamp(esc.x + efx * esc.speed * dt, -WORLD_HALF_SIZE + 12, WORLD_HALF_SIZE - 12);
        esc.z = clamp(esc.z + efz * esc.speed * dt, -WORLD_HALF_SIZE + 12, WORLD_HALF_SIZE - 12);

        // Soft separation from owner ship so escorts never overlap captain
        const dOwn = dist2D(esc.x, esc.z, ownerX, ownerZ);
        if (dOwn < 6.4 && dOwn > 0.001) {
          const push = (6.4 - dOwn) * 0.7;
          esc.x += ((esc.x - ownerX) / dOwn) * push;
          esc.z += ((esc.z - ownerZ) / dOwn) * push;
        }
      } else {
        // AI captain is temporarily respawning — escort slows to hold station
        esc.speed += (0 - esc.speed) * Math.min(1, dt * 2.5);
      }

      // Keep escorts clear of islands
      for (const isl of this.islands) {
        const ix = esc.x - isl.x;
        const iz = esc.z - isl.z;
        const d = Math.hypot(ix, iz);
        const minD = isl.radius + 2.8;
        if (d < minD && d > 0.001) {
          esc.x = isl.x + (ix / d) * minD;
          esc.z = isl.z + (iz / d) * minD;
        }
      }
      for (const ti of this.treasureIslands) {
        const ix = esc.x - ti.x;
        const iz = esc.z - ti.z;
        const d = Math.hypot(ix, iz);
        const minD = ti.radius + 2.6;
        if (d < minD && d > 0.001) {
          esc.x = ti.x + (ix / d) * minD;
          esc.z = ti.z + (iz / d) * minD;
        }
      }

      // Supporting broadside fire (works for both Player escorts and AI Captain escorts!)
      if (esc.cannonCooldown <= 0 && ownerActive) {
        const escortRange = CANNON_RANGE * 0.92;

        if (playerOwner) {
          const cannonMult = this.hasArtifact(playerOwner, 'kraken_cannon') ? 1.25 : 1.0;
          const dmg = Math.round(9 * cannonMult);

          // 1. Fire at owner's locked target if in range
          const locked = this.getLockedTargetInfo(playerOwner);
          if (locked && dist2D(esc.x, esc.z, locked.x, locked.z) <= escortRange) {
            esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
            this.events.push({ type: 'cannon', x: esc.x, z: esc.z, tx: locked.x, tz: locked.z, playerId: playerOwner.id });
            if (locked.ownerId === 0 || locked.ownerId === 1) {
              const rival = this.players[locked.ownerId];
              rival.hp = Math.max(0, rival.hp - dmg);
              rival.shake = Math.max(rival.shake, 0.35);
              this.events.push({ type: 'cannon_hit', x: rival.x, z: rival.z, playerId: rival.id });
              if (rival.hp <= 0) this.handleShipSunk(rival, playerOwner);
            } else {
              const ai = this.aiCaptains[locked.ownerId - 2];
              if (ai && ai.respawnTimer <= 0) {
                ai.hp = Math.max(0, ai.hp - dmg);
                this.events.push({ type: 'cannon_hit', x: ai.x, z: ai.z, playerId: playerOwner.id });
                if (ai.hp <= 0) this.handleAISunk(ai, playerOwner);
              }
            }
            continue;
          }

          // 2. Fire at nearest active AI in range
          const nearAI = this.nearestAI(esc.x, esc.z, escortRange);
          if (nearAI) {
            esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
            this.events.push({ type: 'cannon', x: esc.x, z: esc.z, tx: nearAI.x, tz: nearAI.z, playerId: playerOwner.id });
            nearAI.hp = Math.max(0, nearAI.hp - dmg);
            this.events.push({ type: 'cannon_hit', x: nearAI.x, z: nearAI.z, playerId: playerOwner.id });
            if (nearAI.hp <= 0) this.handleAISunk(nearAI, playerOwner);
            continue;
          }

          // 3. Fire at nearby sea monster
          for (const m of this.monsters) {
            if (m.hp > 0 && dist2D(esc.x, esc.z, m.x, m.z) <= escortRange) {
              esc.cannonCooldown = ESCORT_CANNON_COOLDOWN;
              this.events.push({ type: 'cannon', x: esc.x, z: esc.z, tx: m.x, tz: m.z, playerId: playerOwner.id });
              m.hp -= dmg + 4;
              this.events.push({ type: 'cannon_hit', x: m.x, z: m.z, playerId: playerOwner.id });
              if (m.hp <= 0) {
                m.hp = 0;
                m.respawnTimer = 28;
                playerOwner.monstersDefeated++;
                playerOwner.food += 8;
                playerOwner.supplies += 20;
                playerOwner.gold += 35;
                this.events.push({ type: 'coin', x: m.x, z: m.z, playerId: playerOwner.id });
              }
              break;
            }
          }
        } else if (aiOwner) {
          const dmg = Math.round(7 + aiOwner.skill * 2.2);
          let targetOwner: OwnerId = -1;
          let targetX = 0;
          let targetZ = 0;

          // 1. Prioritize AI captain's current ship target if in range
          if (aiOwner.targetType === 'ship' && aiOwner.targetId !== aiOwner.ownerId) {
            const info = this.getShipTargetInfo(aiOwner.targetId);
            if (info && dist2D(esc.x, esc.z, info.x, info.z) <= escortRange) {
              targetOwner = aiOwner.targetId;
              targetX = info.x;
              targetZ = info.z;
            }
          }

          // 2. Otherwise find nearest enemy ship (other AI or active player) in range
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
            this.events.push({ type: 'cannon', x: esc.x, z: esc.z, tx: targetX, tz: targetZ });
            if (targetOwner === 0 || targetOwner === 1) {
              const tp = this.players[targetOwner];
              if (tp.sinking) continue;
              tp.hp = Math.max(0, tp.hp - dmg);
              tp.shake = Math.max(tp.shake, 0.35);
              this.events.push({ type: 'cannon_hit', x: tp.x, z: tp.z, playerId: tp.id });
              if (tp.hp <= 0) {
                const tookShip = this.capturePlayerShipForAI(aiOwner, tp);
                const respawn = this.findRespawnLocation(
                  tp.id,
                  tp.x,
                  tp.z,
                  PLAYER_START_X[tp.id],
                  tp.id === 0 ? 4 : -4,
                );
                this.startPlayerSinking(
                  tp,
                  respawn.x,
                  respawn.z,
                  Math.floor(tp.maxHp * 0.65),
                  Math.max(2, tp.crew - 1),
                  false,
                );
                const captureNote = tookShip ? ` ${aiOwner.name} claimed an escort!` : '';
                this.setAlert(
                  tp,
                  respawn.islandName
                    ? `Sunk by ${aiOwner.name}'s escort! Regrouping at ${respawn.islandName}...${captureNote}`
                    : `Sunk by ${aiOwner.name}'s escort! Returning to base...${captureNote}`,
                  'danger',
                  3.8,
                );
              }
            } else {
              const otherAI = this.aiCaptains[targetOwner - 2];
              if (otherAI && otherAI.respawnTimer <= 0) {
                otherAI.hp = Math.max(0, otherAI.hp - dmg);
                this.events.push({ type: 'cannon_hit', x: otherAI.x, z: otherAI.z });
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
                    otherAI.waveRoll,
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

    // Soft separation between escort ships
    for (let i = 0; i < this.escorts.length; i++) {
      const a = this.escorts[i];
      if (a.hp <= 0) continue;
      for (let j = i + 1; j < this.escorts.length; j++) {
        const b = this.escorts[j];
        if (b.hp <= 0) continue;
        const d = dist2D(a.x, a.z, b.x, b.z);
        if (d < 5.6 && d > 0.001) {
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

  public step(dt: number, inputs: [PlayerInput, PlayerInput]): void {
    if (this.screen !== 'playing') return;

    this.elapsed += dt;
    this.timeRemaining = Math.max(0, this.timeRemaining - dt);
    if (this.timeRemaining <= 0) {
      this.finishByTimer();
      return;
    }

    // 0. Update dynamic storm zones & periodic ocean swells
    this.updateStorms(dt);

    // 1. Update active players
    for (let i = 0; i < this.playerCount; i++) {
      const p = this.players[i as 0 | 1];
      const inp = inputs[i as 0 | 1];
      this.updatePlayer(p, inp, dt);
    }

    // 1.5. Update AI Rival Captains
    for (const ai of this.aiCaptains) {
      this.updateAICaptain(ai, dt);
    }

    // 1.75. Update Captured Escort Ships & Sinking Ship Animations
    this.updateEscorts(dt);
    this.updateSinkingShips(dt);

    // 2. Ship-to-ship soft separation (active players & AI captains)
    if (this.playerCount === 2) {
      const p0 = this.players[0];
      const p1 = this.players[1];
      const dShips = dist2D(p0.x, p0.z, p1.x, p1.z);
      if (dShips < 6.4 && dShips > 0.001) {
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
        if (d < 6.2 && d > 0.001) {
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
        if (d < 6.2 && d > 0.001) {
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

    // 3. Update islands (production & active raids)
    for (const isl of this.islands) {
      this.updateIsland(isl, dt);
    }

    // 3.5. Proximity discovery for Hidden Treasure Islands
    for (const ti of this.treasureIslands) {
      if (ti.discovered) continue;
      for (let i = 0; i < this.playerCount; i++) {
        const p = this.players[i as 0 | 1];
        if (dist2D(p.x, p.z, ti.x, ti.z) <= TREASURE_DISCOVERY_RADIUS) {
          ti.discovered = true;
          ti.discoveredBy = p.id;
          p.shake = Math.max(p.shake, 0.32);
          this.setAlert(
            p,
            `Hidden Treasure Island Discovered! (${ti.name}) — Dock to claim treasure!`,
            'info',
            4.2,
          );
          this.events.push({
            type: 'treasure_discover',
            x: ti.x,
            z: ti.z,
            playerId: p.id,
            label: 'Hidden Treasure Island Discovered!',
          });
          break;
        }
      }
    }

    // 4. Update sea monsters
    for (const m of this.monsters) {
      this.updateMonster(m, dt);
    }

    // 4.5. Update roaming peaceful Merchant Ships & soft-separate from active player ships
    for (const ms of this.merchants) {
      this.updateMerchant(ms, dt);
      for (let i = 0; i < this.playerCount; i++) {
        const p = this.players[i as 0 | 1];
        const d = dist2D(p.x, p.z, ms.x, ms.z);
        if (d < 6.0 && d > 0.001) {
          const push = (6.0 - d) * 0.6;
          p.x += ((p.x - ms.x) / d) * push;
          p.z += ((p.z - ms.z) / d) * push;
        }
      }
    }

    // 5. Update context prompts
    for (let i = 0; i < this.playerCount; i++) {
      this.updateContextPrompt(this.players[i as 0 | 1]);
    }
  }

  private updateStorms(dt: number): void {
    // Periodic strong ocean swells roll across the sea every ~36s (calm start, then 14s swell wave)
    const swellCycle = (this.elapsed % 36) / 36;
    this.swellIntensity =
      swellCycle >= 0.55 && swellCycle <= 0.95
        ? clamp(Math.sin(((swellCycle - 0.55) / 0.4) * Math.PI) * 0.92, 0, 1)
        : 0;
    this.swellAngle = normalizeAngle(this.swellAngle + dt * 0.045);

    for (const s of this.storms) {
      s.orbitPhase += s.orbitSpeed * dt;
      s.x = clamp(
        s.orbitCenterX + Math.cos(s.orbitPhase) * s.orbitRadiusX,
        -WORLD_HALF_SIZE + s.radius + 10,
        WORLD_HALF_SIZE - s.radius - 10,
      );
      s.z = clamp(
        s.orbitCenterZ + Math.sin(s.orbitPhase * 1.15) * s.orbitRadiusZ,
        -WORLD_HALF_SIZE + s.radius + 10,
        WORLD_HALF_SIZE - s.radius - 10,
      );
      // Gradually rotate storm wind direction for dynamic tactical currents
      s.windAngle = normalizeAngle(s.windAngle + dt * 0.09);
      s.intensity = 0.78 + 0.22 * Math.sin(this.elapsed * 0.9 + s.id * 1.7);

      // Periodic lightning strikes inside each storm zone
      s.lightningFlash = Math.max(0, s.lightningFlash - dt * 3.8);
      s.lightningTimer -= dt;
      if (s.lightningTimer <= 0) {
        s.lightningTimer = 3.2 + ((s.id * 1.37 + this.elapsed * 0.71) % 3.8);
        s.lightningFlash = 1.0;
        this.events.push({ type: 'lightning', x: s.x, z: s.z });
      }
    }
  }

  public sampleStormAt(
    x: number,
    z: number,
  ): { intensity: number; windX: number; windZ: number; windStrength: number; name: string; flash: number } {
    let bestIntensity = 0;
    let windX = 0;
    let windZ = 0;
    let windStrength = 0;
    let name = '';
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
        // Blend storm directional wind with gentle cyclonic swirl
        const swirlAng = Math.atan2(dz, dx) + Math.PI * 0.45;
        const sx = Math.cos(s.windAngle) * 0.76 + Math.cos(swirlAng) * 0.24;
        const sz = Math.sin(s.windAngle) * 0.76 + Math.sin(swirlAng) * 0.24;
        const mag = Math.hypot(sx, sz) || 1;
        windX += (sx / mag) * s.windStrength * eff;
        windZ += (sz / mag) * s.windStrength * eff;
        flash = Math.max(flash, s.lightningFlash * edge);
      }
    }

    return { intensity: clamp(bestIntensity, 0, 1), windX, windZ, windStrength, name, flash };
  }

  private computeWaveMotion(
    x: number,
    z: number,
    yaw: number,
    stormIntensity: number,
    phaseOffset: number,
  ): { heave: number; pitch: number; roll: number } {
    const seaRoughness = 1 + stormIntensity * 2.4 + this.swellIntensity * 1.15;
    const t = this.elapsed;
    const w1 = Math.sin(x * 0.09 + t * 1.6 + phaseOffset) * Math.cos(z * 0.08 + t * 1.25);
    const w2 = Math.sin((x - z) * 0.14 + t * 2.35 + phaseOffset) * 0.55;
    const swellWave = Math.sin(
      (x * Math.cos(this.swellAngle) + z * Math.sin(this.swellAngle)) * 0.075 + t * 2.0,
    );

    const heave = (w1 + w2) * 0.24 * seaRoughness + swellWave * 0.32 * this.swellIntensity;
    // Pitch and roll feel noticeably dramatic inside storms and heavy swells
    const swellHeading = Math.cos(yaw - this.swellAngle);
    const pitch =
      (Math.cos(x * 0.09 + t * 2.2 + phaseOffset) * 0.045 + swellWave * 0.07 * swellHeading) * seaRoughness;
    const roll =
      (Math.sin(z * 0.11 + t * 2.7 + phaseOffset) * 0.075 + Math.cos(t * 3.4 + phaseOffset) * 0.05 * stormIntensity) *
      seaRoughness;

    return {
      heave: clamp(heave, -1.2, 1.35),
      pitch: clamp(pitch, -0.24, 0.24),
      roll: clamp(roll, -0.34, 0.34),
    };
  }

  private updateMerchant(ms: MerchantShipState, dt: number): void {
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
      WORLD_HALF_SIZE - 18,
    );
    const wz = clamp(
      targetIsl.z + Math.sin(targetIsl.dockAngle) * (targetIsl.radius + 17.5),
      -WORLD_HALF_SIZE + 18,
      WORLD_HALF_SIZE - 18,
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
    ms.yaw = normalizeAngle(ms.yaw + clamp(diff, -2.0 * dt, 2.0 * dt));

    const fx = -Math.sin(ms.yaw);
    const fz = -Math.cos(ms.yaw);
    const stormDrag = 1 - stormSample.intensity * 0.22;
    ms.x = clamp(
      ms.x + (fx * ms.speed * stormDrag + stormSample.windX * 0.22) * dt,
      -WORLD_HALF_SIZE + 14,
      WORLD_HALF_SIZE - 14,
    );
    ms.z = clamp(
      ms.z + (fz * ms.speed * stormDrag + stormSample.windZ * 0.22) * dt,
      -WORLD_HALF_SIZE + 14,
      WORLD_HALF_SIZE - 14,
    );

    // Smooth island avoidance so merchant ships skirt cleanly around shores
    for (const isl of this.islands) {
      const ix = ms.x - isl.x;
      const iz = ms.z - isl.z;
      const d = Math.hypot(ix, iz);
      const minD = isl.radius + 4.5;
      if (d < minD && d > 0.001) {
        ms.x = isl.x + (ix / d) * minD;
        ms.z = isl.z + (iz / d) * minD;
      }
    }
    for (const ti of this.treasureIslands) {
      const ix = ms.x - ti.x;
      const iz = ms.z - ti.z;
      const d = Math.hypot(ix, iz);
      const minD = ti.radius + 4.2;
      if (d < minD && d > 0.001) {
        ms.x = ti.x + (ix / d) * minD;
        ms.z = ti.z + (iz / d) * minD;
      }
    }
  }

  private updatePlayer(p: PlayerState, inp: PlayerInput, dt: number): void {
    p.cannonCooldown = Math.max(0, p.cannonCooldown - dt);
    p.boardingCooldown = Math.max(0, p.boardingCooldown - dt);
    p.tradeCooldown = Math.max(0, p.tradeCooldown - dt);
    p.stormAlertCooldown = Math.max(0, p.stormAlertCooldown - dt);
    p.shake = Math.max(0, p.shake - dt * 1.9);

    if (p.alert) {
      p.alert.timer -= dt;
      if (p.alert.timer <= 0) p.alert = null;
    }

    // Sinking animation sequence before respawning at owned island / home waters
    if (p.sinking) {
      p.sinking.elapsed += dt;
      p.sinking.splashTimer -= dt;
      if (p.sinking.splashTimer <= 0 && p.sinking.elapsed < p.sinking.duration * 0.9) {
        p.sinking.splashTimer = 0.26;
        this.events.push({ type: 'splash', x: p.x, z: p.z, playerId: p.id });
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
        this.events.push({ type: 'splash', x: p.x, z: p.z, playerId: p.id });
      }
      return;
    }

    this.validateLockOn(p);

    // Brawl timer recovery
    if (p.brawlTimer > 0) {
      p.brawlTimer -= dt;
      if (p.brawlTimer <= 0) {
        p.brawlTimer = 0;
        p.brawlIncapacitated = 0;
      }
    }

    // Energy & Satisfaction gradual decay (slightly faster so food & rum management is meaningful)
    const diffCfg = DIFFICULTY_SETTINGS[this.difficulty];
    const isMoving = Math.abs(inp.forward) > 0.05;
    const crewScale = 1 + Math.max(0, p.crew - 10) * 0.022;
    const satDecayMult = (this.hasArtifact(p, 'bottomless_rum') ? 0.5 : 1.0) * diffCfg.satDrainMult;
    p.energy = clamp(p.energy - dt * (isMoving ? 1.42 : 0.68) * crewScale * diffCfg.energyDrainMult, 0, 100);
    p.satisfaction = clamp(p.satisfaction - dt * 0.98 * crewScale * satDecayMult, 0, 100);

    // Starvation check
    if (p.energy <= 0.1) {
      p.satisfaction = clamp(p.satisfaction - dt * 1.8 * satDecayMult, 0, 100);
      if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.crew > 2) {
        // Gentle starvation penalty every ~6 seconds
        if (Math.floor(this.elapsed) % 6 === 0) {
          p.crew = Math.max(1, p.crew - 1);
          const feedKey = p.id === 0 ? 'F' : 'M';
          this.setAlert(p, `Your crew is starving! Feed them ([${feedKey}])!`, 'danger', 2.5);
        }
      }
    }

    // Internal Brawl trigger when mood drops too low (threshold scales with difficulty)
    if (p.satisfaction < diffCfg.brawlThreshold && p.brawlTimer <= 0 && p.crew >= 4) {
      p.brawlIncapacitated = Math.min(3, Math.max(2, Math.floor(p.crew * 0.3)));
      p.brawlTimer = 7.5;
      p.shake = Math.max(p.shake, 0.5);
      this.setAlert(
        p,
        `Crew brawl broke out! -${p.brawlIncapacitated} active sailors. Serve rum!`,
        'danger',
        4.0,
      );
      this.events.push({ type: 'brawl', x: p.x, z: p.z, playerId: p.id });
    }

    // Urgent Hull Repair on water (Siren's Hull Plating grants +50% faster hull repairs)
    if (p.repairing) {
      if (p.hp >= p.maxHp) {
        p.hp = p.maxHp;
        p.repairing = false;
        this.setAlert(p, 'Hull repairs complete!', 'info', 2.0);
      } else {
        const repairMult = this.hasArtifact(p, 'siren_hull') ? 1.5 : 1.0;
        p.hp = Math.min(p.maxHp, p.hp + REPAIR_HP_PER_SEC * repairMult * dt);
        p.repairTickTimer -= dt;
        if (p.repairTickTimer <= 0) {
          p.repairTickTimer = 0.85;
          this.events.push({ type: 'repair', x: p.x, z: p.z, playerId: p.id });
        }
      }
    }

    // Sample dynamic storm zone & ocean wave motion at player's position
    const storm = this.sampleStormAt(p.x, p.z);
    const prevInStorm = p.inStormIntensity > 0.18;
    p.inStormIntensity = storm.intensity;
    p.stormName = storm.name;

    // Storms mildly damage ship hull health and crew mood over time
    if (storm.intensity > 0.12) {
      p.hp = Math.max(5, p.hp - dt * STORM_HULL_DPS * storm.intensity * diffCfg.stormStrengthMult);
      p.satisfaction = clamp(p.satisfaction - dt * STORM_MOOD_DPS * storm.intensity * satDecayMult, 0, 100);
    }

    const fx0 = -Math.sin(p.yaw);
    const fz0 = -Math.cos(p.yaw);
    const windMag = Math.hypot(storm.windX, storm.windZ);
    p.stormWindAlign = windMag > 0.01 ? (fx0 * storm.windX + fz0 * storm.windZ) / windMag : 0;

    if (!prevInStorm && storm.intensity > 0.2 && p.stormAlertCooldown <= 0) {
      p.stormAlertCooldown = 9.0;
      this.setAlert(
        p,
        `Entered ${storm.name}! Storm drains hull & mood — ride the tailwind out!`,
        'danger',
        3.4,
      );
    }

    const wave = this.computeWaveMotion(p.x, p.z, p.yaw, storm.intensity, p.id * 1.9);
    p.waveHeave = wave.heave;
    p.wavePitch = wave.pitch;
    p.waveRoll = wave.roll;

    // Lock movement while actively raiding an island dock
    if (p.activeRaidIslandId !== null) {
      p.speed = 0;
      p.turnVel = 0;
      return;
    }

    // Steering & Sailing (Compass of the Swift Wind: +20% base speed & reduced boost hull damage)
    const hasSwiftWind = this.hasArtifact(p, 'swift_wind');
    const energyFactor = 0.65 + 0.35 * (p.energy / 100);
    const levelMult = 1 + (p.speedLevel - 1) * 0.12;
    const artifactSpeedMult = hasSwiftWind ? 1.2 : 1.0;
    const repairSlow = p.repairing ? 0.72 : 1.0;

    // Risk/Reward in storms: tailwind speeds you up, headwind slows you down
    let stormSpeedMult = 1.0;
    if (storm.intensity > 0.08) {
      if (p.stormWindAlign >= 0) {
        stormSpeedMult = 1 + p.stormWindAlign * STORM_TAILWIND_BONUS * storm.intensity;
      } else {
        stormSpeedMult = 1 + p.stormWindAlign * STORM_HEADWIND_PENALTY * storm.intensity;
      }
    }

    let boostMult = 1.0;
    if (inp.boost && inp.forward > 0.1) {
      boostMult = 1.32;
      const stormHeatMult = 1 + storm.intensity * 0.85;
      p.boostHeat = Math.min(4.0, p.boostHeat + dt * (hasSwiftWind ? 0.75 : 1.0) * stormHeatMult);
      p.energy = clamp(p.energy - dt * (2.0 + storm.intensity * 0.7), 0, 100);

      // Risk: boosting inside a storm causes immediate hull strain!
      if (storm.intensity > 0.2) {
        const strainRate = STORM_BOOST_HULL_STRAIN * storm.intensity * (hasSwiftWind ? 0.55 : 1.0);
        p.hp = Math.max(8, p.hp - dt * strainRate);
        p.shake = Math.max(p.shake, 0.22 * storm.intensity);
        if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.stormAlertCooldown <= 5.5) {
          this.setAlert(p, 'Storm waves straining hull under boost! Ease off speed!', 'danger', 2.2);
        }
      }

      // Overusing speed boost slowly damages ship health
      if (p.boostHeat > 1.25) {
        const boostDmgRate = hasSwiftWind ? 3.25 : 6.5;
        p.hp = Math.max(8, p.hp - dt * boostDmgRate);
        if (Math.floor(this.elapsed * 2) !== Math.floor((this.elapsed - dt) * 2) && p.hp < 50) {
          const repairKey = p.id === 0 ? 'C' : ';';
          this.setAlert(p, `Overusing speed boost is damaging the hull! ([${repairKey}] Repair)`, 'danger', 2.0);
        }
      }
    } else {
      p.boostHeat = Math.max(0, p.boostHeat - dt * 1.1);
    }

    const maxSpeed =
      SHIP_BASE_SPEED * artifactSpeedMult * levelMult * energyFactor * repairSlow * boostMult * stormSpeedMult;
    const targetSpeed = inp.forward >= 0 ? inp.forward * maxSpeed : inp.forward * maxSpeed * 0.45;
    const accelLerp = Math.max(1.8, 4.5 - storm.intensity * 2.1 - this.swellIntensity * 0.6);
    p.speed += (targetSpeed - p.speed) * Math.min(1, dt * accelLerp);

    // Heavier turning inertia inside storms & heavy ocean swells
    const turnRate =
      SHIP_TURN_SPEED *
      (0.65 + 0.35 * Math.min(1, Math.abs(p.speed) / 8)) *
      (1 - storm.intensity * 0.22);
    const targetTurnVel = -inp.turn * turnRate;
    const turnResponsiveness = Math.max(2.4, 11.0 - storm.intensity * 7.6 - this.swellIntensity * 2.2);
    p.turnVel += (targetTurnVel - p.turnVel) * Math.min(1, dt * turnResponsiveness);
    // Subtle wave torque nudging heading inside heavy storms
    const waveTorque =
      storm.intensity > 0.15
        ? Math.sin(this.elapsed * 2.6 + p.id * 2.1) * 0.32 * storm.intensity
        : 0;
    p.yaw += (p.turnVel + waveTorque) * dt;

    // Forward vector matches glTF ship bow (-Z) rotated by yaw around Y
    const fx = -Math.sin(p.yaw);
    const fz = -Math.cos(p.yaw);

    // Crosswind & ocean swell drift forces
    const swellDriftX = Math.cos(this.swellAngle) * this.swellIntensity * 2.2;
    const swellDriftZ = Math.sin(this.swellAngle) * this.swellIntensity * 2.2;
    const driftX = storm.windX * 0.55 + swellDriftX;
    const driftZ = storm.windZ * 0.55 + swellDriftZ;

    p.x += (fx * p.speed + driftX) * dt;
    p.z += (fz * p.speed + driftZ) * dt;

    // World boundary clamp
    p.x = clamp(p.x, -WORLD_HALF_SIZE, WORLD_HALF_SIZE);
    p.z = clamp(p.z, -WORLD_HALF_SIZE, WORLD_HALF_SIZE);

    // Island solid collision push-out (smooth sliding around shore)
    for (const isl of this.islands) {
      const dx = p.x - isl.x;
      const dz = p.z - isl.z;
      const d = Math.hypot(dx, dz);
      const minD = isl.radius + 2.8;
      if (d < minD && d > 0.001) {
        p.x = isl.x + (dx / d) * minD;
        p.z = isl.z + (dz / d) * minD;
      }
    }

    // Hidden Treasure Island solid collision push-out
    for (const ti of this.treasureIslands) {
      const dx = p.x - ti.x;
      const dz = p.z - ti.z;
      const d = Math.hypot(dx, dz);
      const minD = ti.radius + 2.6;
      if (d < minD && d > 0.001) {
        p.x = ti.x + (dx / d) * minD;
        p.z = ti.z + (dz / d) * minD;
      }
    }
  }

  private updateIsland(isl: IslandState, dt: number): void {
    // Production on colonized islands scales with garrison size and island resource specialty
    if (isl.owner !== -1 && isl.garrison > 0 && isl.underRaidBy === null) {
      const mult = 1 + isl.garrison * 0.28;
      isl.storedFood = Math.min(45, isl.storedFood + dt * 0.78 * mult * isl.foodRate);
      isl.storedDrinks = Math.min(36, isl.storedDrinks + dt * 0.62 * mult * isl.drinkRate);
      isl.storedSupplies = Math.min(65, isl.storedSupplies + dt * 0.58 * mult * isl.supplyRate);
    }

    // Active Raid resolution (supports both Player and AI attackers)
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
        const atkOwnerId: OwnerId = pAttacker ? pAttacker.id : aiAttacker!.ownerId;
        const atkX = pAttacker ? pAttacker.x : aiAttacker!.x;
        const atkZ = pAttacker ? pAttacker.z : aiAttacker!.z;

        const atkStrength = pAttacker ? this.getPlayerCombatPower(pAttacker) : this.getAICombatPower(aiAttacker!);
        const defStrength = this.getIslandDefensePower(isl, atkOwnerId);

        if (pAttacker) pAttacker.shake = Math.max(pAttacker.shake, 0.4);
        this.events.push({
          type: 'cannon',
          x: atkX,
          z: atkZ,
          tx: isl.x,
          tz: isl.z,
          playerId: pAttacker ? pAttacker.id : undefined,
        });

        // Exchange casualties based on effective combat power (crew + energy + satisfaction)
        if (atkStrength > defStrength) {
          isl.garrison = Math.max(0, isl.garrison - 1);
          // Only take an attacker casualty if the fight is very close
          if (defStrength >= atkStrength * 0.82 && isl.garrison > 0) {
            if (pAttacker && pAttacker.crew > 2) pAttacker.crew -= 1;
            else if (aiAttacker && aiAttacker.crew > 2) aiAttacker.crew -= 1;
          }
        } else {
          // Defender has the upper hand!
          if (pAttacker) pAttacker.crew = Math.max(0, pAttacker.crew - 1);
          else aiAttacker!.crew = Math.max(0, aiAttacker!.crew - 1);
          if (atkStrength >= defStrength * 0.82 && isl.garrison > 1) {
            isl.garrison -= 1;
          }
        }

        if (pAttacker) pAttacker.energy = clamp(pAttacker.energy - 2.5, 0, 100);
        else aiAttacker!.energy = clamp(aiAttacker!.energy - 2.5, 0, 100);
        isl.raidProgress = 1 - isl.garrison / Math.max(1, isl.initialDefenders);

        const remainingCrew = pAttacker ? pAttacker.crew : aiAttacker!.crew;

        // Check Attacker total crew loss first!
        if (remainingCrew <= 0) {
          // Successful defense! Defeated raiders drop extra weapons & supplies and are captured as crew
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
              'info',
              3.8,
            );
            this.events.push({ type: 'coin', x: isl.dockX, z: isl.dockZ, playerId: isl.owner });
          } else if (isl.owner >= 2) {
            const defAI = this.aiCaptains[isl.owner - 2];
            if (defAI && defAI.respawnTimer <= 0) {
              defAI.crew = Math.min(defAI.maxCrew, defAI.crew + shipGain);
            }
          }
          isl.underRaidBy = null;
          isl.raidProgress = 0;
          if (pAttacker) this.handleTotalCrewLoss(pAttacker);
          else this.handleAITotalCrewLoss(aiAttacker!);
          return;
        }

        // Check Attacker Victory (Garrison defeated)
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
            this.events.push({ type: 'territory_shift', x: isl.x, z: isl.z, owner: pAttacker.id, playerId: pAttacker.id });
            this.events.push({ type: 'coin', x: isl.dockX, z: isl.dockZ, playerId: pAttacker.id });
            this.setAlert(
              pAttacker,
              `${isl.name} captured! +${netRecruited} prisoners joined your crew (${station} garrisoned)!`,
              'info',
              3.6,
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
            this.events.push({ type: 'territory_shift', x: isl.x, z: isl.z, owner: aiAttacker.ownerId });
            this.events.push({ type: 'coin', x: isl.dockX, z: isl.dockZ });
          }

          if ((prevOwner === 0 || prevOwner === 1) && prevOwner !== atkOwnerId) {
            const loser = this.players[prevOwner];
            loser.shake = 0.7;
            const captorName = pAttacker ? pAttacker.name : aiAttacker!.name;
            this.setAlert(loser, `${isl.name} was captured by ${captorName}!`, 'danger', 3.8);
          }
          this.checkWinCondition();
        }
      }
    }
  }

  private updateMonster(m: SeaMonsterState, dt: number): void {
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

    // Look for nearest active player in aggro range
    let target: PlayerState | null = null;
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
        m.x += (dx / d) * 7.2 * dt;
        m.z += (dz / d) * 7.2 * dt;
      }
      if (d <= MONSTER_HIT_RANGE && m.attackCooldown <= 0) {
        m.attackCooldown = 2.4;
        target.hp = Math.max(0, target.hp - 14);
        target.shake = Math.max(target.shake, 0.75);
        this.events.push({ type: 'monster', x: m.x, z: m.z, playerId: target.id });
        const fireKey = target.id === 0 ? 'E' : 'Enter';
        this.setAlert(target, `Sea monster attacked! Fire cannons ([${fireKey}])!`, 'danger', 2.4);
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

  private updateContextPrompt(p: PlayerState): void {
    const kRaid = p.id === 0 ? 'E' : 'Enter';
    const kTrade = p.id === 0 ? 'T' : 'P';
    const kSec = p.id === 0 ? 'Q' : '/';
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
        const upgText = p.speedLevel < 4 ? ` | [${kSec}] Upgrade Speed (${upgCost})` : '';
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

    const kLock = p.id === 0 ? 'G' : 'O';
    const formatShipCombat = (dist: number): string => {
      if (dist <= BOARDING_RANGE) {
        if (p.boardingCooldown <= 0) return `[${kRaid}] Board & Capture!`;
        if (p.cannonCooldown <= 0) return `[${kRaid}] Broadside (Board ${Math.ceil(p.boardingCooldown)}s)`;
        return `Reloading (${p.cannonCooldown.toFixed(1)}s) • Board (${Math.ceil(p.boardingCooldown)}s)`;
      }
      if (dist <= CANNON_RANGE) {
        return p.cannonCooldown > 0
          ? `Cannons Reloading (${p.cannonCooldown.toFixed(1)}s)`
          : `[${kRaid}] Broadside`;
      }
      return 'Sail closer to fire';
    };

    const locked = this.getLockedTargetInfo(p);
    if (locked) {
      const combatStr = formatShipCombat(locked.dist);
      p.contextPrompt = `LOCKED: ${locked.name} (HP ${Math.round(locked.hp)} • Crew ${locked.crew}) — ${combatStr} | [${kLock}] Unlock`;
      return;
    }

    if (this.playerCount === 2) {
      const rd = dist2D(p.x, p.z, rival.x, rival.z);
      if (rd <= TRADE_RANGE) {
        const deal = this.describeRivalTrade(p, rival);
        const tradeStr =
          p.tradeCooldown > 0
            ? `Trade (${Math.ceil(p.tradeCooldown)}s)`
            : `[${kTrade}] ${deal.prompt}`;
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
        p.contextPrompt =
          p.cannonCooldown > 0
            ? `Sea Monster: Cannons Reloading (${p.cannonCooldown.toFixed(1)}s)...`
            : `Sea Monster: [${kRaid}] Fire Cannons!`;
        return;
      }
    }

    p.contextPrompt = '';
  }

  private checkWinCondition(): void {
    if (this.screen !== 'playing') return;
    const c0 = this.getOwnedIslandCount(0);
    const c1 = this.playerCount === 2 ? this.getOwnedIslandCount(1) : 0;
    if (c0 >= ISLANDS_TO_WIN) {
      this.screen = 'gameover';
      this.winnerId = 0;
      this.winReason = `${this.players[0].name} conquered ${c0} islands and forged a maritime empire!`;
    } else if (this.playerCount === 2 && c1 >= ISLANDS_TO_WIN) {
      this.screen = 'gameover';
      this.winnerId = 1;
      this.winReason = `${this.players[1].name} conquered ${c1} islands and forged a maritime empire!`;
    } else {
      for (const ai of this.aiCaptains) {
        const cai = this.getOwnedIslandCount(ai.ownerId);
        if (cai >= ISLANDS_TO_WIN) {
          this.screen = 'gameover';
          this.winnerId = ai.ownerId;
          this.winReason = `${ai.name} conquered ${cai} islands and seized the maritime empire!`;
          return;
        }
      }
    }
  }

  private finishByTimer(): void {
    const s0 = this.getImperialScore(0);
    this.screen = 'gameover';

    if (this.playerCount === 1) {
      let bestAi: AICaptainState | null = null;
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
        this.winReason = bestAi
          ? `Time's up! ${this.players[0].name} achieved the highest Empire Score (${s0} vs ${bestAi.name}'s ${bestAiScore}).`
          : `Time's up! ${this.players[0].name} forged a maritime empire with ${s0} Empire Score.`;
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

  public getSnapshot(): GameSnapshot {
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
        escorts: e0,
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
          stormWindAlign: Math.round(p0.stormWindAlign * 100) / 100,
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
          stormWindAlign: Math.round(p1.stormWindAlign * 100) / 100,
        },
      ],
      escorts: this.escorts
        .filter((e) => e.hp > 0)
        .map((e) => ({
          id: e.id,
          ownerId: e.ownerId,
          name: e.name,
          x: Math.round(e.x * 10) / 10,
          z: Math.round(e.z * 10) / 10,
          hp: Math.round(e.hp),
          crew: e.crew,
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
        targetType: ai.targetType,
      })),
      islands: this.islands.map((isl) => ({
        id: isl.id,
        name: isl.name,
        owner: isl.owner,
        garrison: isl.garrison,
      })),
      treasureIslands: this.treasureIslands.map((ti) => ({
        id: ti.id,
        name: ti.name,
        x: ti.x,
        z: ti.z,
        discovered: ti.discovered,
        looted: ti.looted,
        lootedBy: ti.lootedBy,
        artifactId: ti.artifactId,
      })),
      merchants: this.merchants.map((ms) => ({
        id: ms.id,
        name: ms.name,
        x: Math.round(ms.x * 10) / 10,
        z: Math.round(ms.z * 10) / 10,
        crew: ms.crew,
        offerType: ms.offerType,
      })),
      storms: this.storms.map((s) => ({
        id: s.id,
        name: s.name,
        x: Math.round(s.x * 10) / 10,
        z: Math.round(s.z * 10) / 10,
        radius: s.radius,
        windAngle: Math.round(s.windAngle * 100) / 100,
        intensity: Math.round(s.intensity * 100) / 100,
      })),
    };
  }
}
