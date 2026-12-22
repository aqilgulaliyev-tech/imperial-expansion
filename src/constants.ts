import type { AIDifficulty, ArtifactDef, ArtifactId, IslandBiome, MerchantOfferType } from './types';

export const WORLD_HALF_SIZE = 340;
export const MATCH_DURATION_SEC = 480; // 8 minutes
export const ISLANDS_TO_WIN = 15;
export const STARTING_GOLD = 60;
export const MAX_AI_CAPTAINS = 10;
export const MAX_STORMS = 6;

export const PLAYER_START_X: [number, number] = [-240, 240];
export const PLAYER_START_Z: [number, number] = [-8, -8];

export const TEAM_COLORS: Record<number, number> = {
  [-1]: 0xe2b75c, // Neutral gold
  0: 0xe84c3d,    // P1 Crimson
  1: 0x3498db,    // P2 Sapphire
};

export const TEAM_HEX: Record<number, string> = {
  [-1]: '#e2b75c',
  0: '#e84c3d',
  1: '#3498db',
};

export const AI_PALETTE: Array<{ hex: number; css: string }> = [
  { hex: 0x2ecc71, css: '#2ecc71' }, // Emerald
  { hex: 0x9b59b6, css: '#9b59b6' }, // Amethyst
  { hex: 0xf39c12, css: '#f39c12' }, // Tangerine
  { hex: 0x1abc9c, css: '#1abc9c' }, // Teal
  { hex: 0xe84393, css: '#e84393' }, // Magenta
  { hex: 0xa3cb38, css: '#a3cb38' }, // Lime
  { hex: 0xff7979, css: '#ff7979' }, // Coral
  { hex: 0x6c5ce7, css: '#6c5ce7' }, // Indigo
  { hex: 0xe67e22, css: '#e67e22' }, // Copper
  { hex: 0x00d2d3, css: '#00d2d3' }, // Cyan
];

export function getOwnerColorHex(owner: number): number {
  if (owner in TEAM_COLORS) return TEAM_COLORS[owner];
  const aiIdx = owner - 2;
  if (aiIdx >= 0 && aiIdx < AI_PALETTE.length) return AI_PALETTE[aiIdx].hex;
  return TEAM_COLORS[-1];
}

export function getOwnerColorCss(owner: number): string {
  if (owner in TEAM_HEX) return TEAM_HEX[owner];
  const aiIdx = owner - 2;
  if (aiIdx >= 0 && aiIdx < AI_PALETTE.length) return AI_PALETTE[aiIdx].css;
  return TEAM_HEX[-1];
}

export const AI_CAPTAIN_NAMES: string[] = [
  'Capt. Blacktide',
  'Capt. Aurelia',
  'Capt. Ironwake',
  'Capt. Corvus',
  'Capt. Redfin',
  'Capt. Vesper',
  'Capt. Brineclaw',
  'Capt. Kestrel',
  'Capt. Solis',
  'Capt. Galeborn',
  'Capt. Rook',
  'Capt. Driftwood',
  'Capt. Flintlock',
  'Capt. Maris',
  'Capt. Stormhelm',
  'Capt. Oakhart',
  'Capt. Skerry',
  'Capt. Halcyon',
  'Capt. Reefwalker',
  'Capt. Sable',
];

export const AI_SPAWN_POINTS: Array<{ x: number; z: number }> = [
  { x: -135, z: -225 },
  { x: 135, z: 225 },
  { x: 135, z: -225 },
  { x: -135, z: 225 },
  { x: 0, z: -72 },
  { x: 0, z: 72 },
  { x: -255, z: -155 },
  { x: 255, z: 155 },
  { x: 255, z: -155 },
  { x: -255, z: 155 },
];

export interface DifficultyConfig {
  label: string;
  stormCount: number;
  monsterCount: number;
  energyDrainMult: number;
  satDrainMult: number;
  brawlThreshold: number;
  stormStrengthMult: number;
  tierWeights: [number, number, number]; // [weak, average, strong]
}

export const DIFFICULTY_SETTINGS: Record<AIDifficulty, DifficultyConfig> = {
  easy: {
    label: 'Easy',
    stormCount: 3,
    monsterCount: 8,
    energyDrainMult: 0.8,
    satDrainMult: 0.8,
    brawlThreshold: 20,
    stormStrengthMult: 0.85,
    tierWeights: [0.6, 0.3, 0.1],
  },
  moderate: {
    label: 'Moderate',
    stormCount: 4,
    monsterCount: 11,
    energyDrainMult: 1.0,
    satDrainMult: 1.0,
    brawlThreshold: 25,
    stormStrengthMult: 1.0,
    tierWeights: [0.25, 0.5, 0.25],
  },
  competitive: {
    label: 'Competitive',
    stormCount: 6,
    monsterCount: 15,
    energyDrainMult: 1.35,
    satDrainMult: 1.38,
    brawlThreshold: 32,
    stormStrengthMult: 1.25,
    tierWeights: [0.1, 0.25, 0.65],
  },
};

export interface IslandDef {
  id: number;
  name: string;
  x: number;
  z: number;
  radius: number;
  dockAngle: number;
  initialGarrison: number;
  biome: IslandBiome;
  foodRate: number;
  drinkRate: number;
  supplyRate: number;
}

export const ISLAND_DEFS: IslandDef[] = [
  // Central contested archipelago (5)
  { id: 0, name: 'Crown Citadel', x: 0, z: 0, radius: 17.5, dockAngle: 0.4, initialGarrison: 5, biome: 'volcanic', foodRate: 1.2, drinkRate: 1.1, supplyRate: 1.5 },
  { id: 1, name: 'Northwatch Bastion', x: 0, z: -122, radius: 15.0, dockAngle: Math.PI * 0.5, initialGarrison: 4, biome: 'emerald', foodRate: 1.1, drinkRate: 1.2, supplyRate: 1.1 },
  { id: 2, name: 'Southwind Harbor', x: 0, z: 122, radius: 15.0, dockAngle: -Math.PI * 0.5, initialGarrison: 3, biome: 'coral', foodRate: 1.3, drinkRate: 1.0, supplyRate: 1.0 },
  { id: 3, name: 'Sunken Spire', x: -8, z: -252, radius: 13.5, dockAngle: 1.5, initialGarrison: 3, biome: 'volcanic', foodRate: 0.9, drinkRate: 1.0, supplyRate: 1.5 },
  { id: 4, name: 'Frostpeak Reach', x: 8, z: 252, radius: 14.0, dockAngle: -1.5, initialGarrison: 3, biome: 'misty', foodRate: 1.0, drinkRate: 1.3, supplyRate: 1.3 },

  // West sector — Player 1 side (12)
  { id: 5, name: 'Whispering Reef', x: -85, z: -55, radius: 13.0, dockAngle: 0.25, initialGarrison: 2, biome: 'coral', foodRate: 1.0, drinkRate: 1.3, supplyRate: 1.1 },
  { id: 6, name: 'Driftwood Cay', x: -88, z: 62, radius: 13.0, dockAngle: -0.3, initialGarrison: 2, biome: 'tropical', foodRate: 1.3, drinkRate: 1.1, supplyRate: 1.0 },
  { id: 7, name: 'Amber Cove', x: -105, z: -175, radius: 13.5, dockAngle: 1.05, initialGarrison: 0, biome: 'golden', foodRate: 1.0, drinkRate: 1.4, supplyRate: 1.0 },
  { id: 8, name: 'Emerald Shoal', x: -105, z: 175, radius: 13.5, dockAngle: -1.05, initialGarrison: 0, biome: 'emerald', foodRate: 1.2, drinkRate: 1.3, supplyRate: 1.0 },
  { id: 9, name: 'Pearl Cay', x: -180, z: -68, radius: 14.0, dockAngle: 2.35, initialGarrison: 0, biome: 'tropical', foodRate: 1.3, drinkRate: 1.0, supplyRate: 0.9 },
  { id: 10, name: 'Palm Haven', x: -182, z: 68, radius: 14.0, dockAngle: -2.35, initialGarrison: 0, biome: 'tropical', foodRate: 1.4, drinkRate: 1.1, supplyRate: 0.9 },
  { id: 11, name: 'Stormcrag', x: -205, z: -185, radius: 15.0, dockAngle: 0.75, initialGarrison: 2, biome: 'volcanic', foodRate: 0.9, drinkRate: 1.0, supplyRate: 1.5 },
  { id: 12, name: 'Mistwood Fjord', x: -205, z: 185, radius: 14.5, dockAngle: -0.75, initialGarrison: 2, biome: 'misty', foodRate: 1.1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 13, name: 'Northveil Isle', x: -145, z: -285, radius: 13.0, dockAngle: 1.3, initialGarrison: 0, biome: 'misty', foodRate: 1.0, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 14, name: 'Sunlit Atoll', x: -145, z: 285, radius: 13.0, dockAngle: -1.3, initialGarrison: 0, biome: 'golden', foodRate: 1.3, drinkRate: 1.2, supplyRate: 1.0 },
  { id: 15, name: 'Ironbay Cliff', x: -292, z: -125, radius: 13.5, dockAngle: 0.45, initialGarrison: 0, biome: 'volcanic', foodRate: 0.9, drinkRate: 1.0, supplyRate: 1.4 },
  { id: 16, name: 'Coral Sanctuary', x: -292, z: 125, radius: 13.5, dockAngle: -0.45, initialGarrison: 0, biome: 'coral', foodRate: 1.2, drinkRate: 1.2, supplyRate: 1.1 },

  // East sector — Player 2 side (12)
  { id: 17, name: 'Sapphire Outpost', x: 85, z: 55, radius: 13.0, dockAngle: Math.PI + 0.25, initialGarrison: 2, biome: 'emerald', foodRate: 1.0, drinkRate: 1.3, supplyRate: 1.1 },
  { id: 18, name: 'Azure Shoal', x: 88, z: -62, radius: 13.0, dockAngle: Math.PI - 0.3, initialGarrison: 2, biome: 'coral', foodRate: 1.3, drinkRate: 1.1, supplyRate: 1.0 },
  { id: 19, name: 'Sunfire Isle', x: 105, z: -175, radius: 13.5, dockAngle: Math.PI - 1.05, initialGarrison: 0, biome: 'tropical', foodRate: 1.0, drinkRate: 1.4, supplyRate: 1.0 },
  { id: 20, name: 'Jade Lagoon', x: 105, z: 175, radius: 13.5, dockAngle: -Math.PI + 1.05, initialGarrison: 0, biome: 'emerald', foodRate: 1.2, drinkRate: 1.3, supplyRate: 1.0 },
  { id: 21, name: 'Golden Bay', x: 180, z: -68, radius: 14.0, dockAngle: 0.78, initialGarrison: 0, biome: 'golden', foodRate: 1.3, drinkRate: 1.0, supplyRate: 0.9 },
  { id: 22, name: 'Coconut Reach', x: 182, z: 68, radius: 14.0, dockAngle: -0.78, initialGarrison: 0, biome: 'tropical', foodRate: 1.4, drinkRate: 1.1, supplyRate: 0.9 },
  { id: 23, name: 'Ironcliff Keep', x: 205, z: -185, radius: 15.0, dockAngle: Math.PI - 0.75, initialGarrison: 2, biome: 'volcanic', foodRate: 0.9, drinkRate: 1.0, supplyRate: 1.5 },
  { id: 24, name: 'Frosthaven Cove', x: 205, z: 185, radius: 14.5, dockAngle: -Math.PI + 0.75, initialGarrison: 2, biome: 'misty', foodRate: 1.1, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 25, name: 'Glacierspire', x: 145, z: -285, radius: 13.0, dockAngle: Math.PI - 1.3, initialGarrison: 0, biome: 'misty', foodRate: 1.0, drinkRate: 1.3, supplyRate: 1.2 },
  { id: 26, name: 'Marigold Key', x: 145, z: 285, radius: 13.0, dockAngle: -Math.PI + 1.3, initialGarrison: 0, biome: 'golden', foodRate: 1.3, drinkRate: 1.2, supplyRate: 1.0 },
  { id: 27, name: 'Crimson Crag', x: 292, z: -125, radius: 13.5, dockAngle: Math.PI - 0.45, initialGarrison: 0, biome: 'volcanic', foodRate: 0.9, drinkRate: 1.0, supplyRate: 1.4 },
  { id: 28, name: 'Starfish Reef', x: 292, z: 125, radius: 13.5, dockAngle: -Math.PI + 0.45, initialGarrison: 0, biome: 'coral', foodRate: 1.2, drinkRate: 1.2, supplyRate: 1.1 },
];

export const MONSTER_HOMES: Array<{ x: number; z: number }> = [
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
  { x: -55, z: 0 },
];

export interface MerchantDef {
  id: number;
  name: string;
  offerType: MerchantOfferType;
  route: number[];
  speed: number;
  crew: number;
}

export const MERCHANT_DEFS: MerchantDef[] = [
  { id: 0, name: 'SS Golden Gull', offerType: 'provisions', route: [9, 5, 1, 7, 11, 15, 10], speed: 8.0, crew: 7 },
  { id: 1, name: 'MS Tradewind', offerType: 'provisions', route: [21, 18, 1, 19, 23, 27, 22], speed: 8.0, crew: 8 },
  { id: 2, name: 'SS Saffron Star', offerType: 'shipwright', route: [16, 10, 6, 0, 17, 22, 28, 21, 18, 5, 9, 15], speed: 8.6, crew: 10 },
  { id: 3, name: 'MS Ivory Compass', offerType: 'rum_cargo', route: [13, 3, 25, 19, 1, 7], speed: 8.3, crew: 6 },
  { id: 4, name: 'SS Amber Tide', offerType: 'gold_buyer', route: [14, 4, 26, 20, 2, 8], speed: 8.3, crew: 9 },
];

export interface StormDef {
  id: number;
  name: string;
  orbitCenterX: number;
  orbitCenterZ: number;
  orbitRadiusX: number;
  orbitRadiusZ: number;
  orbitPhase: number;
  orbitSpeed: number;
  radius: number;
  windAngle: number;
  windStrength: number;
}

export const STORM_DEFS: StormDef[] = [
  {
    id: 0,
    name: 'Tempest Eye',
    orbitCenterX: -125,
    orbitCenterZ: -40,
    orbitRadiusX: 70,
    orbitRadiusZ: 95,
    orbitPhase: 0.4,
    orbitSpeed: 0.085,
    radius: 44,
    windAngle: 0.55,
    windStrength: 9.5,
  },
  {
    id: 1,
    name: 'Gale Maelstrom',
    orbitCenterX: 125,
    orbitCenterZ: 35,
    orbitRadiusX: 72,
    orbitRadiusZ: 92,
    orbitPhase: 2.3,
    orbitSpeed: 0.08,
    radius: 44,
    windAngle: -2.4,
    windStrength: 9.5,
  },
  {
    id: 2,
    name: 'Squall Front',
    orbitCenterX: 0,
    orbitCenterZ: -175,
    orbitRadiusX: 120,
    orbitRadiusZ: 55,
    orbitPhase: 4.1,
    orbitSpeed: 0.072,
    radius: 46,
    windAngle: 0.15,
    windStrength: 10.2,
  },
  {
    id: 3,
    name: 'Abyssal Cyclone',
    orbitCenterX: 0,
    orbitCenterZ: 175,
    orbitRadiusX: 118,
    orbitRadiusZ: 55,
    orbitPhase: 1.2,
    orbitSpeed: 0.075,
    radius: 46,
    windAngle: -2.95,
    windStrength: 10.2,
  },
  // Extra Competitive-tier dynamic storm zones (indices 4..5)
  {
    id: 4,
    name: 'Vortex Squall',
    orbitCenterX: -225,
    orbitCenterZ: 0,
    orbitRadiusX: 55,
    orbitRadiusZ: 145,
    orbitPhase: 0.9,
    orbitSpeed: 0.09,
    radius: 42,
    windAngle: 1.4,
    windStrength: 10.8,
  },
  {
    id: 5,
    name: 'Dread Typhoon',
    orbitCenterX: 225,
    orbitCenterZ: 0,
    orbitRadiusX: 55,
    orbitRadiusZ: 145,
    orbitPhase: 3.7,
    orbitSpeed: 0.09,
    radius: 42,
    windAngle: -1.65,
    windStrength: 10.8,
  },
];

export const SHIP_BASE_SPEED = 13.5;
export const SHIP_TURN_SPEED = 1.85;
export const STORM_TAILWIND_BONUS = 0.28;
export const STORM_HEADWIND_PENALTY = 0.18;
export const STORM_BOOST_HULL_STRAIN = 5.0;
export const STORM_HULL_DPS = 2.6;
export const STORM_MOOD_DPS = 2.8;
export const DOCK_INTERACT_RADIUS = 13.5;
export const CANNON_RANGE = 38.0;
export const BOARDING_RANGE = 13.5;
export const LOCK_ON_RANGE = 56.0;
export const LOCK_ON_BREAK_RANGE = 76.0;
export const MAX_ESCORT_SHIPS = 1;
export const ESCORT_CREW_THRESHOLD = 25;
export const SINK_ANIM_DURATION = 1.8;
export const ESCORT_CANNON_COOLDOWN = 3.2;
export const TRADE_RANGE = 22.0;
export const MERCHANT_TRADE_RANGE = 20.0;
export const MONSTER_AGGRO_RANGE = 24.0;
export const MONSTER_HIT_RANGE = 8.5;

export const PLAYER_CANNON_COOLDOWN = 1.5;
export const PLAYER_WARNING_CANNON_COOLDOWN = 1.5;
export const SHIP_BOARDING_COOLDOWN = 4.5;
export const ISLAND_RAID_TICK_SEC = 1.1;

export const STARTING_FOOD = 12;
export const STARTING_DRINKS = 10;
export const FEED_FOOD_COST = 10;
export const FEED_ENERGY_GAIN = 26;
export const DRINK_COST = 8;
export const DRINK_SAT_GAIN = 28;
export const UPGRADE_BASE_COST = 25;
export const REPAIR_CREW_ASSIGNED = 3;
export const REPAIR_HP_PER_SEC = 9.0;
export const COLONIZE_MIN_GARRISON = 3;

export const TREASURE_ISLAND_COUNT = 6;
export const TREASURE_DISCOVERY_RADIUS = 52.0;
export const TREASURE_INTERACT_RADIUS = 14.5;
export const TREASURE_REWARD_GOLD = 250;
export const TREASURE_REWARD_FOOD = 10;
export const TREASURE_REWARD_DRINKS = 8;
export const TREASURE_REWARD_SUPPLIES = 25;

export const TREASURE_ISLAND_NAMES: string[] = [
  'Mistveil Atoll',
  'Sunken Vault Cay',
  'Gilded Mirage',
  'Relic Shoals',
  'Phantom Reef',
  'Sovereign Hoard',
];

// Out-of-the-way outer-sea anchor pools (6 sectors, 2 candidates each + jitter, clear of regular islands)
export const TREASURE_QUADRANT_ANCHORS: Array<Array<{ x: number; z: number }>> = [
  // NW far corner
  [
    { x: -298, z: -268 },
    { x: -255, z: -295 },
  ],
  // North mid-outer
  [
    { x: -72, z: -305 },
    { x: 72, z: -305 },
  ],
  // NE far corner
  [
    { x: 298, z: -268 },
    { x: 255, z: -295 },
  ],
  // SW far corner
  [
    { x: -298, z: 268 },
    { x: -255, z: 295 },
  ],
  // South mid-outer
  [
    { x: -72, z: 305 },
    { x: 72, z: 305 },
  ],
  // SE far corner
  [
    { x: 298, z: 268 },
    { x: 255, z: 295 },
  ],
];

export const ARTIFACTS: Record<ArtifactId, ArtifactDef> = {
  swift_wind: {
    id: 'swift_wind',
    name: 'Compass of the Swift Wind',
    shortName: 'Swift Wind',
    description: '+20% base ship speed & 50% less boost hull damage',
    color: '#5ce1e6',
  },
  kraken_cannon: {
    id: 'kraken_cannon',
    name: 'Golden Kraken Cannon',
    shortName: 'Kraken Cannon',
    description: '+35% broadside cannon damage',
    color: '#ff9f43',
  },
  bottomless_rum: {
    id: 'bottomless_rum',
    name: 'Bottomless Rum Cask',
    shortName: 'Rum Cask',
    description: 'Crew mood decays 50% slower',
    color: '#c56cf0',
  },
  siren_hull: {
    id: 'siren_hull',
    name: "Siren's Hull Plating",
    shortName: 'Siren Hull',
    description: '+40 max ship health & 50% faster hull repairs',
    color: '#2ecc71',
  },
};

export const ARTIFACT_IDS: ArtifactId[] = [
  'swift_wind',
  'kraken_cannon',
  'bottomless_rum',
  'siren_hull',
];
