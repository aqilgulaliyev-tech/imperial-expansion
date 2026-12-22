export type OwnerId = number; // -1 = neutral, 0 = P1, 1 = P2, 2..11 = AI captains

export type ScreenState = 'title' | 'playing' | 'gameover';

export type AIDifficulty = 'easy' | 'moderate' | 'competitive';

export type AIStrengthTier = 'weak' | 'average' | 'strong';

export interface MatchConfig {
  p1Name: string;
  p2Name: string;
  aiCount: number; // 1..10
  difficulty: AIDifficulty;
  playerCount: 1 | 2;
}

export type IslandBiome = 'tropical' | 'volcanic' | 'emerald' | 'coral' | 'golden' | 'misty';

export type ArtifactId = 'swift_wind' | 'kraken_cannon' | 'bottomless_rum' | 'siren_hull';

export type MerchantOfferType = 'provisions' | 'shipwright' | 'rum_cargo' | 'gold_buyer';

export interface ArtifactDef {
  id: ArtifactId;
  name: string;
  shortName: string;
  description: string;
  color: string;
}

export interface PlayerInput {
  forward: number; // -1..1
  turn: number;    // -1..1
  boost: boolean;
}

export interface AlertMessage {
  text: string;
  kind: 'danger' | 'info';
  timer: number;
}

export interface PlayerState {
  id: 0 | 1;
  name: string;
  x: number;
  z: number;
  yaw: number;
  speed: number;
  hp: number;
  maxHp: number;
  crew: number;
  brawlIncapacitated: number;
  brawlTimer: number;
  repairing: boolean;
  repairTickTimer: number;
  boostHeat: number;
  food: number;
  drinks: number;
  supplies: number;
  gold: number;
  weaponsBonus: number;
  energy: number;       // 0..100
  satisfaction: number; // 0..100
  speedLevel: number;   // 1..4
  cannonCooldown: number;
  cannonCooldownMax: number;
  boardingCooldown: number;
  tradeCooldown: number;
  prisonersCaptured: number;
  monstersDefeated: number;
  tradesCompleted: number;
  treasureGold: number;
  artifacts: ArtifactId[];
  shake: number;
  alert: AlertMessage | null;
  activeRaidIslandId: number | null;
  contextPrompt: string;
  turnVel: number;
  inStormIntensity: number;
  stormWindAlign: number;
  stormName: string;
  stormAlertCooldown: number;
  waveHeave: number;
  wavePitch: number;
  waveRoll: number;
  lockedTargetOwnerId: OwnerId | null;
  sinking: {
    elapsed: number;
    duration: number;
    rollDir: number;
    splashTimer: number;
    respawnX: number;
    respawnZ: number;
    pendingHp: number;
    pendingCrew: number;
    resetStats: boolean;
  } | null;
}

export interface SinkingShipState {
  id: number;
  ownerId: OwnerId;
  x: number;
  z: number;
  yaw: number;
  elapsed: number;
  duration: number;
  rollDir: number;
  scale: number;
  splashTimer: number;
}

export interface EscortShipState {
  id: number;
  ownerId: OwnerId;
  name: string;
  x: number;
  z: number;
  yaw: number;
  speed: number;
  hp: number;
  maxHp: number;
  crew: number;
  cannonCooldown: number;
  formationSlot: number;
  waveHeave: number;
  wavePitch: number;
  waveRoll: number;
}

export interface AICaptainState {
  id: number;       // 0..9
  ownerId: OwnerId; // 2..11
  name: string;
  colorHex: number;
  colorCss: string;
  tier: AIStrengthTier;
  skill: number;    // 0.55..1.35
  x: number;
  z: number;
  homeX: number;
  homeZ: number;
  yaw: number;
  speed: number;
  turnVel: number;
  hp: number;
  maxHp: number;
  crew: number;
  maxCrew: number;
  food: number;
  drinks: number;
  supplies: number;
  gold: number;
  weaponsBonus: number;
  energy: number;
  satisfaction: number;
  speedLevel: number;
  cannonCooldown: number;
  boardingCooldown: number;
  tradeCooldown: number;
  activeRaidIslandId: number | null;
  targetType: 'explore' | 'island' | 'ship' | 'merchant' | 'retreat';
  targetId: number;
  targetX: number;
  targetZ: number;
  decisionTimer: number;
  respawnTimer: number;
  inStormIntensity: number;
  waveHeave: number;
  wavePitch: number;
  waveRoll: number;
}

export interface IslandState {
  id: number;
  name: string;
  x: number;
  z: number;
  radius: number;
  dockAngle: number;
  dockX: number;
  dockZ: number;
  biome: IslandBiome;
  foodRate: number;
  drinkRate: number;
  supplyRate: number;
  owner: OwnerId;
  garrison: number;
  storedFood: number;
  storedDrinks: number;
  storedSupplies: number;
  droppedWeapons: number;
  underRaidBy: OwnerId | null;
  raidProgress: number; // 0..1
  raidTickTimer: number;
  initialDefenders: number;
  raidAttackerStartCrew: number;
}

export interface TreasureIslandState {
  id: number;
  name: string;
  x: number;
  z: number;
  radius: number;
  dockAngle: number;
  dockX: number;
  dockZ: number;
  artifactId: ArtifactId;
  discovered: boolean;
  discoveredBy: OwnerId;
  looted: boolean;
  lootedBy: OwnerId;
}

export interface SeaMonsterState {
  id: number;
  x: number;
  z: number;
  homeX: number;
  homeZ: number;
  patrolAngle: number;
  yaw: number;
  hp: number;
  maxHp: number;
  respawnTimer: number;
  attackCooldown: number;
  bobPhase: number;
}

export interface MerchantShipState {
  id: number;
  name: string;
  x: number;
  z: number;
  yaw: number;
  speed: number;
  crew: number;
  offerType: MerchantOfferType;
  route: number[];
  waypointIndex: number;
  dwellTimer: number;
  tradeCooldowns: [number, number];
  waveHeave: number;
  wavePitch: number;
  waveRoll: number;
}

export interface StormZoneState {
  id: number;
  name: string;
  x: number;
  z: number;
  radius: number;
  windAngle: number;
  windStrength: number;
  intensity: number;
  lightningTimer: number;
  lightningFlash: number;
  orbitCenterX: number;
  orbitCenterZ: number;
  orbitRadiusX: number;
  orbitRadiusZ: number;
  orbitPhase: number;
  orbitSpeed: number;
}

export interface SimEvent {
  type:
    | 'cannon'
    | 'splash'
    | 'coin'
    | 'trade'
    | 'alert'
    | 'repair'
    | 'cheer'
    | 'brawl'
    | 'monster'
    | 'territory_shift'
    | 'cannon_hit'
    | 'treasure_discover'
    | 'treasure_claim'
    | 'lightning'
    | 'capture';
  x: number;
  z: number;
  tx?: number;
  tz?: number;
  owner?: OwnerId;
  playerId?: 0 | 1;
  artifactId?: ArtifactId;
  label?: string;
}

export interface GameSnapshot {
  screen: ScreenState;
  playerCount: 1 | 2;
  timeRemaining: number;
  score: number;
  lives: number;
  winnerId: OwnerId;
  winReason: string;
  difficulty: AIDifficulty;
  aiCount: number;
  swellIntensity: number;
  player: {
    x: number;
    z: number;
    hp: number;
    crew: number;
    islands: number;
    gold: number;
    escorts: number;
  };
  players: [
    {
      name: string;
      x: number;
      z: number;
      hp: number;
      maxHp: number;
      crew: number;
      energy: number;
      satisfaction: number;
      food: number;
      drinks: number;
      supplies: number;
      gold: number;
      speedLevel: number;
      islands: number;
      escorts: number;
      lockedTargetOwnerId: OwnerId | null;
      repairing: boolean;
      raiding: boolean;
      tradesCompleted: number;
      treasureGold: number;
      artifacts: ArtifactId[];
      contextPrompt: string;
      cannonCooldown: number;
      cannonCooldownMax: number;
      boardingCooldown: number;
      inStorm: boolean;
      stormIntensity: number;
      stormWindAlign: number;
    },
    {
      name: string;
      x: number;
      z: number;
      hp: number;
      maxHp: number;
      crew: number;
      energy: number;
      satisfaction: number;
      food: number;
      drinks: number;
      supplies: number;
      gold: number;
      speedLevel: number;
      islands: number;
      escorts: number;
      lockedTargetOwnerId: OwnerId | null;
      repairing: boolean;
      raiding: boolean;
      tradesCompleted: number;
      treasureGold: number;
      artifacts: ArtifactId[];
      contextPrompt: string;
      cannonCooldown: number;
      cannonCooldownMax: number;
      boardingCooldown: number;
      inStorm: boolean;
      stormIntensity: number;
      stormWindAlign: number;
    },
  ];
  escorts: Array<{
    id: number;
    ownerId: OwnerId;
    name: string;
    x: number;
    z: number;
    hp: number;
    crew: number;
  }>;
  aiCaptains: Array<{
    id: number;
    ownerId: OwnerId;
    name: string;
    tier: AIStrengthTier;
    x: number;
    z: number;
    hp: number;
    crew: number;
    islands: number;
    escorts: number;
    colorCss: string;
    targetType: string;
  }>;
  islands: Array<{ id: number; name: string; owner: OwnerId; garrison: number }>;
  treasureIslands: Array<{
    id: number;
    name: string;
    x: number;
    z: number;
    discovered: boolean;
    looted: boolean;
    lootedBy: OwnerId;
    artifactId: ArtifactId;
  }>;
  merchants: Array<{
    id: number;
    name: string;
    x: number;
    z: number;
    crew: number;
    offerType: MerchantOfferType;
  }>;
  storms: Array<{
    id: number;
    name: string;
    x: number;
    z: number;
    radius: number;
    windAngle: number;
    intensity: number;
  }>;
}

export interface GameHandle {
  state: GameSnapshot;
  sim(seconds: number): void;
  pause(): void;
  resume(): void;
  startMatch(p1Name?: string, p2Name?: string, aiCount?: number, difficulty?: AIDifficulty, playerCount?: 1 | 2): void;
  triggerAction(playerId: 0 | 1, action: 'primary' | 'tradeCollect' | 'secondary' | 'feed' | 'drink' | 'repair' | 'lock'): void;
  teleportPlayerToIsland(playerId: 0 | 1, islandId: number): void;
  teleportPlayerToTreasure(playerId: 0 | 1, treasureIndex: number): void;
  teleportPlayerToMerchant(playerId: 0 | 1, merchantIndex: number): void;
  teleportPlayerToRival(playerId: 0 | 1): void;
  teleportPlayerToStorm(playerId: 0 | 1, stormIndex: number): void;
  teleportPlayerToAI(playerId: 0 | 1, aiIndex: number): void;
  teleportPlayerToMonster(playerId: 0 | 1, monsterIndex: number): void;
}

declare global {
  interface Window {
    game?: GameHandle;
  }
}
