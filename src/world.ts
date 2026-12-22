import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  AI_PALETTE,
  getOwnerColorHex,
  MAX_AI_CAPTAINS,
  MAX_ESCORT_SHIPS,
  MAX_STORMS,
  MONSTER_HOMES,
  STORM_DEFS,
  TEAM_COLORS,
  WORLD_HALF_SIZE,
} from './constants';
import type { GameSimulation } from './simulation';
import type { IslandBiome, OwnerId, SimEvent } from './types';

interface EscortVisual {
  root: THREE.Group;
  flagMat: THREE.MeshStandardMaterial;
  ringMat: THREE.MeshBasicMaterial;
  lastOwner: OwnerId;
}

interface MonsterVisual {
  root: THREE.Group;
  head: THREE.Object3D | null;
  tentacles: Array<{ obj: THREE.Object3D; baseRx: number; baseRy: number; baseRz: number }>;
  wakeMat: THREE.ShaderMaterial;
}

interface LockReticleVisual {
  group: THREE.Group;
  ring: THREE.Group;
  line: THREE.Line;
  linePositions: Float32Array;
}

interface IslandVisual {
  group: THREE.Group;
  flagMat: THREE.MeshStandardMaterial;
  dockRingMat: THREE.MeshBasicMaterial;
  crateGlow: THREE.Mesh;
  lastOwner: OwnerId;
}

interface TreasureIslandVisual {
  group: THREE.Group;
  shoreGroup: THREE.Group;
  lidPivot: THREE.Group;
  chestGlowMat: THREE.MeshStandardMaterial;
  dockRingMat: THREE.MeshBasicMaterial;
  mistMat: THREE.ShaderMaterial;
  beamMat: THREE.ShaderMaterial;
  floatingGem: THREE.Mesh;
  lidOpenAmt: number;
}

interface PooledParticle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  gravity: number;
  scale0: number;
}

interface Cannonball {
  mesh: THREE.Mesh;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
}

interface SinkingShipVisual {
  root: THREE.Group;
  flagMat: THREE.MeshStandardMaterial;
  lastOwner: OwnerId;
}

interface StormVisual {
  group: THREE.Group;
  cloudGroup: THREE.Group;
  upperCloudGroup: THREE.Group;
  cloudBaseMat: THREE.MeshStandardMaterial;
  cloudTopMat: THREE.MeshStandardMaterial;
  ringMat: THREE.ShaderMaterial;
  rainGroup: THREE.Group;
  rainMat: THREE.ShaderMaterial;
  boltGroup: THREE.Group;
  boltMat: THREE.LineBasicMaterial;
  windArrow: THREE.Mesh;
}

export class GameWorld {
  public scene: THREE.Scene;
  public titleCamera: THREE.PerspectiveCamera;
  public cameras: [THREE.PerspectiveCamera, THREE.PerspectiveCamera];
  private oceanMat: THREE.ShaderMaterial;
  private shoreTexture: THREE.DataTexture;
  private shipRoots: [THREE.Group, THREE.Group];
  private escortVisuals: EscortVisual[] = [];
  private sinkingShipVisuals: SinkingShipVisual[] = [];
  private lockReticles: LockReticleVisual[] = [];
  private aiShipRoots: THREE.Group[] = [];
  private merchantRoots: THREE.Group[] = [];
  private islandVisuals: IslandVisual[] = [];
  private treasureVisuals: TreasureIslandVisual[] = [];
  private stormVisuals: StormVisual[] = [];
  private monsterVisuals: MonsterVisual[] = [];
  private particles: PooledParticle[] = [];
  private cannonballs: Cannonball[] = [];
  private sunLight: THREE.DirectionalLight;
  private calmFogColor = new THREE.Color(0x76b8d8);
  private stormFogColor = new THREE.Color(0x223648);
  private tmpFogColor = new THREE.Color();
  private elapsed = 0;

  // Shared particle geometries & materials
  private sparkGeo = new THREE.OctahedronGeometry(0.42, 0);
  private smokeGeo = new THREE.DodecahedronGeometry(0.65, 0);
  private ballGeo = new THREE.SphereGeometry(0.32, 8, 6);
  private goldMat = new THREE.MeshStandardMaterial({
    color: 0xffd54f,
    emissive: 0xffa000,
    emissiveIntensity: 1.4,
    roughness: 0.25,
    metalness: 0.85,
  });
  private mysticMat = new THREE.MeshStandardMaterial({
    color: 0x7ef9ff,
    emissive: 0x2ec4d6,
    emissiveIntensity: 1.35,
    roughness: 0.2,
    metalness: 0.65,
  });
  private smokeMat = new THREE.MeshStandardMaterial({
    color: 0xe8ecf0,
    roughness: 0.95,
    transparent: true,
    opacity: 0.78,
  });
  private splashMat = new THREE.MeshStandardMaterial({
    color: 0xdff6ff,
    emissive: 0x6dd5fa,
    emissiveIntensity: 0.4,
    roughness: 0.3,
  });
  private woodMat = new THREE.MeshStandardMaterial({
    color: 0xd89b52,
    emissive: 0x7c4a12,
    emissiveIntensity: 0.5,
    roughness: 0.7,
  });
  private ballMat = new THREE.MeshStandardMaterial({
    color: 0x222428,
    roughness: 0.4,
    metalness: 0.8,
  });

  constructor() {
    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(0x76b8d8, 0.00125);

    this.titleCamera = new THREE.PerspectiveCamera(46, 16 / 9, 1, 1400);
    this.cameras = [
      new THREE.PerspectiveCamera(48, 8 / 9, 1, 900),
      new THREE.PerspectiveCamera(48, 8 / 9, 1, 900),
    ];

    this.shipRoots = [new THREE.Group(), new THREE.Group()];
    this.scene.add(this.shipRoots[0], this.shipRoots[1]);

    // Balanced 3-point sunlit nautical rig
    const hemi = new THREE.HemisphereLight(0xbbe6ff, 0x1a4966, 1.35);
    this.scene.add(hemi);

    this.sunLight = new THREE.DirectionalLight(0xfff1d0, 2.55);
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
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);

    const rim = new THREE.DirectionalLight(0x6ec6ff, 0.65);
    rim.position.set(-180, 95, -150);
    this.scene.add(rim);

    // Atmospheric gradient sky dome (radius 1200 fits cleanly inside titleCamera far=1400)
    const skyGeo = new THREE.SphereGeometry(1200, 24, 16);
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uZenith: { value: new THREE.Color('#1d6ca8') },
        uHorizon: { value: new THREE.Color('#9ed8ee') },
        uGround: { value: new THREE.Color('#0c3b5e') },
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
      `,
    });
    this.scene.add(new THREE.Mesh(skyGeo, skyMat));

    // Pre-allocate bathymetry & shoreline distance DataTexture (baked in loadAssets)
    const shoreSize = 256;
    const shoreData = new Uint8Array(shoreSize * shoreSize * 4);
    this.shoreTexture = new THREE.DataTexture(shoreData, shoreSize, shoreSize, THREE.RGBAFormat);
    this.shoreTexture.magFilter = THREE.LinearFilter;
    this.shoreTexture.minFilter = THREE.LinearFilter;
    this.shoreTexture.wrapS = THREE.ClampToEdgeWrapping;
    this.shoreTexture.wrapT = THREE.ClampToEdgeWrapping;
    this.shoreTexture.needsUpdate = true;

    // Elevated Stylized 3D Ocean Shader (layered directional waves, normal lighting, caustics, sun glints, Fresnel, bathymetry & shoreline surf)
    const oceanGeo = new THREE.PlaneGeometry(2400, 2400, 220, 220);
    oceanGeo.rotateX(-Math.PI / 2);
    this.oceanMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uWorldHalf: { value: WORLD_HALF_SIZE },
        uShoreExtent: { value: WORLD_HALF_SIZE + 44 },
        uShoreMap: { value: this.shoreTexture },
        uAbyssColor: { value: new THREE.Color('#052a4a') },
        uDeepColor: { value: new THREE.Color('#084b78') },
        uMidColor: { value: new THREE.Color('#0e78a6') },
        uShallowColor: { value: new THREE.Color('#25c2c9') },
        uStormColor: { value: new THREE.Color('#081a29') },
        uSkyReflectColor: { value: new THREE.Color('#9ce0f7') },
        uSunColor: { value: new THREE.Color('#fff5d6') },
        uFoamColor: { value: new THREE.Color('#ecfbff') },
        uSunDir: { value: new THREE.Vector3(140, 220, 120).normalize() },
        uFogColor: { value: new THREE.Color(0x76b8d8) },
        uFogDensity: { value: 0.00125 },
        uSwellIntensity: { value: 0 },
        uSwellDir: { value: new THREE.Vector2(0.81, 0.58) },
        uStorms: {
          value: [
            new THREE.Vector4(0, 0, 1, 0),
            new THREE.Vector4(0, 0, 1, 0),
            new THREE.Vector4(0, 0, 1, 0),
            new THREE.Vector4(0, 0, 1, 0),
            new THREE.Vector4(0, 0, 1, 0),
            new THREE.Vector4(0, 0, 1, 0),
          ],
        },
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
      `,
    });
    const ocean = new THREE.Mesh(oceanGeo, this.oceanMat);
    ocean.receiveShadow = true;
    this.scene.add(ocean);

    // Pre-allocate particle pool (no runtime shader recompiles)
    for (let i = 0; i < 130; i++) {
      const m = new THREE.Mesh(this.sparkGeo, this.goldMat);
      m.visible = false;
      this.scene.add(m);
      this.particles.push({ mesh: m, vx: 0, vy: 0, vz: 0, life: 0, maxLife: 1, gravity: 9, scale0: 1 });
    }
    for (let i = 0; i < 16; i++) {
      const bm = new THREE.Mesh(this.ballGeo, this.ballMat);
      bm.visible = false;
      this.scene.add(bm);
      this.cannonballs.push({ mesh: bm, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0 });
    }
  }

  private bakeShoreTexture(sim: GameSimulation): void {
    const size = 256;
    const data = this.shoreTexture.image.data as Uint8Array;
    const extent = WORLD_HALF_SIZE + 44;
    const allIslands: Array<{ x: number; z: number; r: number }> = [];
    for (const isl of sim.islands) allIslands.push({ x: isl.x, z: isl.z, r: isl.radius });
    for (const ti of sim.treasureIslands) allIslands.push({ x: ti.x, z: ti.z, r: ti.radius });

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
        // R: shallow turquoise lagoon shelf (extends 26 units beyond shoreline)
        const shallow = Math.max(0, Math.min(1, 1 - Math.max(0, minEdgeDist) / 26.0));
        // G: fine animated shoreline surf foam band (extends 6.5 units from shoreline)
        const surf = Math.max(0, Math.min(1, 1 - Math.max(0, minEdgeDist) / 6.5));
        // B: gentle large-scale ocean bathymetry variation
        const bathy =
          0.5 +
          0.28 * Math.sin(wx * 0.014 + wz * 0.009) +
          0.22 * Math.cos(wx * 0.011 - wz * 0.017);

        const idx = (y * size + x) * 4;
        data[idx + 0] = Math.round(shallow * 255);
        data[idx + 1] = Math.round(surf * 255);
        data[idx + 2] = Math.round(Math.max(0, Math.min(1, bathy)) * 255);
        data[idx + 3] = 255;
      }
    }
    this.shoreTexture.needsUpdate = true;
  }

  public async loadAssets(sim: GameSimulation): Promise<void> {
    this.bakeShoreTexture(sim);
    const loader = new GLTFLoader();
    const [shipGltf, fortGltf, palmGltf, monsterGltf] = await Promise.all([
      loader.loadAsync('assets/models/ship.glb'),
      loader.loadAsync('assets/models/island_fort.glb'),
      loader.loadAsync('assets/models/palm_tree.glb'),
      loader.loadAsync('assets/models/sea_monster.glb'),
    ]);

    // Setup 2 Player Ships
    for (let i = 0; i < 2; i++) {
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.38);
      clone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material as THREE.MeshStandardMaterial;
          if (mat && mat.name === 'TeamFlag') {
            const tinted = mat.clone();
            tinted.color.setHex(TEAM_COLORS[i as 0 | 1]);
            tinted.emissive.setHex(TEAM_COLORS[i as 0 | 1]);
            tinted.emissiveIntensity = 0.25;
            child.material = tinted;
          } else if (mat && mat.name === 'SailCloth') {
            const sailMat = mat.clone();
            sailMat.color.setHex(i === 0 ? 0xfff0e6 : 0xe8f4ff);
            child.material = sailMat;
          }
        }
      });

      // Team ring beneath ship on water for instant split-screen readability
      const ringGeo = new THREE.RingGeometry(3.4, 4.1, 24);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color: TEAM_COLORS[i as 0 | 1],
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.y = 0.35;
      this.shipRoots[i].add(clone, ring);
    }

    // Setup Pre-Allocated Captured Escort Ships (supports both players and all AI captains)
    const escortRingGeo = new THREE.RingGeometry(2.5, 3.05, 24);
    escortRingGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_ESCORT_SHIPS * (2 + MAX_AI_CAPTAINS); i++) {
      const root = new THREE.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.08);
      let flagMat = new THREE.MeshStandardMaterial({ color: TEAM_COLORS[0], roughness: 0.5 });
      clone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material as THREE.MeshStandardMaterial;
          if (mat && mat.name === 'TeamFlag') {
            flagMat = mat.clone();
            flagMat.color.setHex(TEAM_COLORS[0]);
            flagMat.emissive.setHex(TEAM_COLORS[0]);
            flagMat.emissiveIntensity = 0.32;
            child.material = flagMat;
          } else if (mat && mat.name === 'SailCloth') {
            const sailMat = mat.clone();
            sailMat.color.setHex(0xf4f0e8);
            child.material = sailMat;
          }
        }
      });
      const ringMat = new THREE.MeshBasicMaterial({
        color: TEAM_COLORS[0],
        transparent: true,
        opacity: 0.65,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(escortRingGeo, ringMat);
      ring.position.y = 0.34;
      root.add(clone, ring);
      root.visible = false;
      this.scene.add(root);
      this.escortVisuals.push({ root, flagMat, ringMat, lastOwner: -1 });
    }

    // Setup Pre-Allocated Sinking Ship Pool (used for defeated AI ships & dismissed escorts)
    for (let i = 0; i < 12; i++) {
      const root = new THREE.Group();
      const clone = shipGltf.scene.clone(true);
      let flagMat = new THREE.MeshStandardMaterial({ color: TEAM_COLORS[-1], roughness: 0.5 });
      clone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material as THREE.MeshStandardMaterial;
          if (mat && mat.name === 'TeamFlag') {
            flagMat = mat.clone();
            flagMat.color.setHex(TEAM_COLORS[-1]);
            flagMat.emissive.setHex(TEAM_COLORS[-1]);
            flagMat.emissiveIntensity = 0.28;
            child.material = flagMat;
          } else if (mat && mat.name === 'SailCloth') {
            const sailMat = mat.clone();
            sailMat.color.setHex(0xeef2f6);
            child.material = sailMat;
          }
        }
      });
      root.add(clone);
      root.visible = false;
      this.scene.add(root);
      this.sinkingShipVisuals.push({ root, flagMat, lastOwner: -99 });
    }

    // Setup Target Lock-On Reticles (1 per player, pre-allocated for zero runtime shader recompiles)
    const lockOuterGeo = new THREE.RingGeometry(4.5, 5.25, 32);
    lockOuterGeo.rotateX(-Math.PI / 2);
    const tickGeo = new THREE.BoxGeometry(0.42, 0.16, 1.85);
    for (let i = 0; i < 2; i++) {
      const group = new THREE.Group();
      const ring = new THREE.Group();
      const reticleMat = new THREE.MeshBasicMaterial({
        color: i === 0 ? 0xff6b6b : 0x54a0ff,
        transparent: true,
        opacity: 0.9,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const outerMesh = new THREE.Mesh(lockOuterGeo, reticleMat);
      ring.add(outerMesh);

      const tickMat = new THREE.MeshBasicMaterial({
        color: 0xffd54f,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      });
      for (let t = 0; t < 4; t++) {
        const ang = (t * Math.PI) / 2;
        const tick = new THREE.Mesh(tickGeo, tickMat);
        tick.position.set(Math.sin(ang) * 5.4, 0.05, Math.cos(ang) * 5.4);
        tick.rotation.y = ang;
        ring.add(tick);
      }
      ring.position.y = 0.52;
      group.add(ring);
      group.visible = false;
      this.scene.add(group);

      const linePositions = new Float32Array(6);
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
      const lineMat = new THREE.LineBasicMaterial({
        color: 0xffd54f,
        transparent: true,
        opacity: 0.55,
      });
      const line = new THREE.Line(lineGeo, lineMat);
      line.frustumCulled = false;
      line.visible = false;
      this.scene.add(line);

      this.lockReticles.push({ group, ring, line, linePositions });
    }

    // Setup Stylized Islands with Biome Variety
    const biomeMaterials: Record<
      IslandBiome,
      { sand: THREE.MeshStandardMaterial; grass: THREE.MeshStandardMaterial; rock: THREE.MeshStandardMaterial }
    > = {
      tropical: {
        sand: new THREE.MeshStandardMaterial({ color: 0xe8cf8e, roughness: 0.9 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x3b8c40, roughness: 0.85 }),
        rock: new THREE.MeshStandardMaterial({ color: 0x6f747a, roughness: 0.9 }),
      },
      volcanic: {
        sand: new THREE.MeshStandardMaterial({ color: 0x8f8070, roughness: 0.92 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x4c594f, roughness: 0.88 }),
        rock: new THREE.MeshStandardMaterial({ color: 0x3b4048, roughness: 0.92 }),
      },
      emerald: {
        sand: new THREE.MeshStandardMaterial({ color: 0xe2d5a4, roughness: 0.88 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x227d53, roughness: 0.84 }),
        rock: new THREE.MeshStandardMaterial({ color: 0x5a6e66, roughness: 0.9 }),
      },
      coral: {
        sand: new THREE.MeshStandardMaterial({ color: 0xf0d6b2, roughness: 0.88 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x589b50, roughness: 0.85 }),
        rock: new THREE.MeshStandardMaterial({ color: 0xc67c6e, roughness: 0.88 }),
      },
      golden: {
        sand: new THREE.MeshStandardMaterial({ color: 0xefd07a, roughness: 0.88 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x7c9638, roughness: 0.85 }),
        rock: new THREE.MeshStandardMaterial({ color: 0x9c8254, roughness: 0.9 }),
      },
      misty: {
        sand: new THREE.MeshStandardMaterial({ color: 0xb9c7cd, roughness: 0.9 }),
        grass: new THREE.MeshStandardMaterial({ color: 0x456b64, roughness: 0.86 }),
        rock: new THREE.MeshStandardMaterial({ color: 0x738590, roughness: 0.92 }),
      },
    };

    for (const isl of sim.islands) {
      const group = new THREE.Group();
      group.position.set(isl.x, 0, isl.z);
      const mats = biomeMaterials[isl.biome];

      // Sandy beach base
      const beachGeo = new THREE.CylinderGeometry(isl.radius * 0.86, isl.radius * 1.04, 1.4, 14);
      const beach = new THREE.Mesh(beachGeo, mats.sand);
      beach.position.y = 0.35;
      beach.receiveShadow = true;
      group.add(beach);

      // Raised biome mound
      const hillHeight = isl.biome === 'volcanic' ? 3.0 : isl.biome === 'misty' ? 2.7 : 2.2;
      const hillGeo = new THREE.CylinderGeometry(isl.radius * 0.54, isl.radius * 0.82, hillHeight, 12);
      const hill = new THREE.Mesh(hillGeo, mats.grass);
      hill.position.y = 1.05 + hillHeight * 0.32;
      hill.receiveShadow = true;
      hill.castShadow = true;
      group.add(hill);

      // Decorative rock outcrop
      const rockGeo = new THREE.DodecahedronGeometry(isl.radius * (isl.biome === 'volcanic' ? 0.28 : 0.22), 0);
      const rock = new THREE.Mesh(rockGeo, mats.rock);
      rock.position.set(-isl.radius * 0.42, isl.biome === 'volcanic' ? 2.9 : 2.3, isl.radius * 0.26);
      rock.scale.set(1.2, isl.biome === 'volcanic' ? 1.35 : 0.85, 1.0);
      rock.castShadow = true;
      group.add(rock);

      // Stronghold Fort + Dock oriented along dockAngle
      const fort = fortGltf.scene.clone(true);
      fort.scale.setScalar(1.35);
      fort.position.set(
        Math.cos(isl.dockAngle) * (isl.radius * 0.56),
        0.55,
        Math.sin(isl.dockAngle) * (isl.radius * 0.56),
      );
      // Fort pier faces -Z locally; rotate so -Z points along (cos(dockAngle), sin(dockAngle))
      fort.rotation.y = Math.atan2(-Math.cos(isl.dockAngle), -Math.sin(isl.dockAngle));

      let flagMat = new THREE.MeshStandardMaterial({ color: TEAM_COLORS[-1], roughness: 0.5 });
      fort.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const m = child.material as THREE.MeshStandardMaterial;
          if (m && m.name === 'FortFlag') {
            flagMat = m.clone();
            flagMat.color.setHex(TEAM_COLORS[isl.owner]);
            flagMat.emissive.setHex(TEAM_COLORS[isl.owner]);
            flagMat.emissiveIntensity = 0.25;
            child.material = flagMat;
          }
        }
      });
      group.add(fort);

      // Stylized Palm Trees around the biome (varied count by biome & size)
      const palmCount = isl.biome === 'volcanic' ? 2 : isl.radius >= 14 ? 5 : 4;
      for (let t = 0; t < palmCount; t++) {
        const a = isl.dockAngle + 1.2 + t * ((Math.PI * 1.45) / palmCount);
        const r = isl.radius * (0.4 + (t % 2) * 0.17);
        const palm = palmGltf.scene.clone(true);
        palm.scale.setScalar(0.92 + (t % 3) * 0.16);
        palm.position.set(Math.cos(a) * r, isl.biome === 'volcanic' ? 2.75 : 2.45, Math.sin(a) * r);
        palm.rotation.y = a * 1.7;
        palm.traverse((c) => {
          if (c instanceof THREE.Mesh) c.castShadow = true;
        });
        group.add(palm);
      }

      // Glowing Dock Zone Ring on the water
      const dockRingGeo = new THREE.RingGeometry(4.2, 5.2, 28);
      dockRingGeo.rotateX(-Math.PI / 2);
      const dockRingMat = new THREE.MeshBasicMaterial({
        color: TEAM_COLORS[isl.owner],
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
      });
      const dockRing = new THREE.Mesh(dockRingGeo, dockRingMat);
      dockRing.position.set(isl.dockX - isl.x, 0.42, isl.dockZ - isl.z);
      group.add(dockRing);

      // Floating Golden Supply Indicator at Dock
      const crateGlow = new THREE.Mesh(
        new THREE.OctahedronGeometry(0.95, 0),
        this.goldMat,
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
        lastOwner: isl.owner,
      });
    }

    // Setup Hidden Treasure Islands (ancient ruins, glowing chest, mist ring, golden shimmer aura)
    const treasureSandMat = new THREE.MeshStandardMaterial({ color: 0xf2d179, roughness: 0.82, metalness: 0.12 });
    const treasureStoneMat = new THREE.MeshStandardMaterial({ color: 0x3b4856, roughness: 0.88, metalness: 0.1 });
    const ruinMarbleMat = new THREE.MeshStandardMaterial({ color: 0xcabca0, roughness: 0.85, metalness: 0.05 });
    const chestWoodMat = new THREE.MeshStandardMaterial({ color: 0x6b3b18, roughness: 0.72, metalness: 0.08 });
    const chestTrimMat = new THREE.MeshStandardMaterial({
      color: 0xf4c44e,
      emissive: 0x8a5b00,
      emissiveIntensity: 0.35,
      roughness: 0.28,
      metalness: 0.88,
    });

    for (const ti of sim.treasureIslands) {
      const group = new THREE.Group();
      group.position.set(ti.x, 0, ti.z);

      // Golden sandy beach base
      const beach = new THREE.Mesh(
        new THREE.CylinderGeometry(ti.radius * 0.84, ti.radius * 1.05, 1.35, 14),
        treasureSandMat,
      );
      beach.position.y = 0.35;
      beach.receiveShadow = true;
      group.add(beach);

      // Dark ancient basalt mound
      const mound = new THREE.Mesh(
        new THREE.CylinderGeometry(ti.radius * 0.54, ti.radius * 0.78, 2.1, 12),
        treasureStoneMat,
      );
      mound.position.y = 1.55;
      mound.castShadow = true;
      mound.receiveShadow = true;
      group.add(mound);

      // Oriented shore group so ruins, chest, and dock ring align cleanly with dockAngle
      const shoreGroup = new THREE.Group();
      shoreGroup.rotation.y = Math.atan2(-Math.cos(ti.dockAngle), -Math.sin(ti.dockAngle));
      group.add(shoreGroup);

      // Ancient Stone Ruins Archway behind the chest
      const pillarGeo = new THREE.CylinderGeometry(0.62, 0.78, 5.2, 8);
      const leftPillar = new THREE.Mesh(pillarGeo, ruinMarbleMat);
      leftPillar.position.set(-2.6, 4.4, 2.2);
      leftPillar.castShadow = true;
      leftPillar.receiveShadow = true;
      shoreGroup.add(leftPillar);

      const rightPillar = new THREE.Mesh(pillarGeo, ruinMarbleMat);
      rightPillar.position.set(2.6, 4.4, 2.2);
      rightPillar.castShadow = true;
      rightPillar.receiveShadow = true;
      shoreGroup.add(rightPillar);

      const lintel = new THREE.Mesh(new THREE.BoxGeometry(6.8, 1.05, 1.45), ruinMarbleMat);
      lintel.position.set(0, 7.1, 2.2);
      lintel.rotation.z = 0.04;
      lintel.castShadow = true;
      shoreGroup.add(lintel);

      // Broken flanking ancient columns
      const brokenColA = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.6, 3.0, 8), ruinMarbleMat);
      brokenColA.position.set(-4.6, 3.2, 0.4);
      brokenColA.rotation.z = 0.14;
      brokenColA.castShadow = true;
      shoreGroup.add(brokenColA);

      const brokenColB = new THREE.Mesh(new THREE.CylinderGeometry(0.48, 0.58, 2.4, 8), ruinMarbleMat);
      brokenColB.position.set(4.5, 2.9, -0.4);
      brokenColB.rotation.z = -0.18;
      brokenColB.castShadow = true;
      shoreGroup.add(brokenColB);

      // Stepped stone altar on the shore
      const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.9, 0.9, 8), ruinMarbleMat);
      pedestal.position.set(0, 2.55, -2.4);
      pedestal.receiveShadow = true;
      pedestal.castShadow = true;
      shoreGroup.add(pedestal);

      // Glowing Treasure Chest on the shore altar
      const chestRoot = new THREE.Group();
      chestRoot.position.set(0, 3.0, -2.4);
      shoreGroup.add(chestRoot);

      const chestBase = new THREE.Mesh(new THREE.BoxGeometry(2.5, 1.35, 1.7), chestWoodMat);
      chestBase.position.y = 0.68;
      chestBase.castShadow = true;
      chestRoot.add(chestBase);

      // Gold metal straps on chest
      const strapL = new THREE.Mesh(new THREE.BoxGeometry(0.24, 1.4, 1.78), chestTrimMat);
      strapL.position.set(-0.82, 0.68, 0);
      const strapR = new THREE.Mesh(new THREE.BoxGeometry(0.24, 1.4, 1.78), chestTrimMat);
      strapR.position.set(0.82, 0.68, 0);
      chestRoot.add(strapL, strapR);

      // Inner glowing gold hoard
      const chestGlowMat = new THREE.MeshStandardMaterial({
        color: 0xffe066,
        emissive: 0xffb300,
        emissiveIntensity: 1.8,
        roughness: 0.2,
        metalness: 0.9,
      });
      const goldPile = new THREE.Mesh(new THREE.BoxGeometry(2.15, 0.45, 1.35), chestGlowMat);
      goldPile.position.y = 1.25;
      chestRoot.add(goldPile);

      // Hinged chest lid (pivots open when looted)
      const lidPivot = new THREE.Group();
      lidPivot.position.set(0, 1.35, 0.85);
      const lidMesh = new THREE.Mesh(new THREE.BoxGeometry(2.56, 0.58, 1.74), chestWoodMat);
      lidMesh.position.set(0, 0.28, -0.85);
      lidMesh.castShadow = true;
      const lidTrim = new THREE.Mesh(new THREE.BoxGeometry(2.62, 0.2, 0.34), chestTrimMat);
      lidTrim.position.set(0, 0.24, -1.68);
      lidPivot.add(lidMesh, lidTrim);
      chestRoot.add(lidPivot);

      // Floating golden artifact crystal above the chest
      const floatingGem = new THREE.Mesh(new THREE.OctahedronGeometry(0.9, 0), chestGlowMat);
      floatingGem.position.set(0, 5.4, -2.4);
      shoreGroup.add(floatingGem);

      // Subtle Golden Shimmer Light Beam rising from the chest
      const beamMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uIntensity: { value: 1.0 },
          uColor: { value: new THREE.Color('#ffd66b') },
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
        `,
      });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 2.6, 15.0, 16, 1, true), beamMat);
      beam.position.set(0, 10.2, -2.4);
      shoreGroup.add(beam);

      // Subtle Mysterious Swirling Mist / Fog Ring around the island on the water
      const mistMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uOpacity: { value: 0.42 },
          uColor: { value: new THREE.Color('#c8f4ff') },
          uGold: { value: new THREE.Color('#ffe28a') },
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
        `,
      });
      const mistGeo = new THREE.RingGeometry(ti.radius * 1.02, ti.radius * 1.86, 36);
      const mist = new THREE.Mesh(mistGeo, mistMat);
      mist.rotation.x = -Math.PI / 2;
      mist.position.y = 0.52;
      group.add(mist);

      // Glowing Treasure Dock Ring on the water
      const dockRingGeo = new THREE.RingGeometry(3.8, 4.9, 28);
      dockRingGeo.rotateX(-Math.PI / 2);
      const dockRingMat = new THREE.MeshBasicMaterial({
        color: 0xffd54f,
        transparent: true,
        opacity: 0.78,
        side: THREE.DoubleSide,
      });
      const dockRing = new THREE.Mesh(dockRingGeo, dockRingMat);
      dockRing.position.set(0, 0.44, -(ti.radius + 3.0));
      shoreGroup.add(dockRing);

      // Add 2 gnarled palms on the back ridge
      for (let t = 0; t < 2; t++) {
        const palm = palmGltf.scene.clone(true);
        palm.scale.setScalar(0.85 + t * 0.14);
        palm.position.set(t === 0 ? -4.2 : 4.2, 2.35, 4.0);
        palm.rotation.y = t * 2.4;
        palm.traverse((c) => {
          if (c instanceof THREE.Mesh) c.castShadow = true;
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
        lidOpenAmt: 0,
      });
    }

    // Setup Articulated Sea Monsters (pre-allocate max pool for Competitive difficulty)
    const wakeGeo = new THREE.RingGeometry(1.8, 6.2, 32);
    wakeGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MONSTER_HOMES.length; i++) {
      const home = MONSTER_HOMES[i];
      const root = new THREE.Group();
      const clone = monsterGltf.scene.clone(true);
      clone.scale.setScalar(1.38);
      let head: THREE.Object3D | null = null;
      const tentacles: Array<{ obj: THREE.Object3D; baseRx: number; baseRy: number; baseRz: number }> = [];
      clone.traverse((c) => {
        if (c instanceof THREE.Mesh) {
          c.castShadow = true;
          c.receiveShadow = true;
        }
        if (c.name === 'KrakenHead') {
          head = c;
        } else if (c.name.startsWith('Tentacle_') && !c.name.includes('Suckers')) {
          tentacles.push({
            obj: c,
            baseRx: c.rotation.x,
            baseRy: c.rotation.y,
            baseRz: c.rotation.z,
          });
        }
      });

      // Frothy churning water ring beneath each sea monster
      const wakeMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        uniforms: {
          uTime: { value: i * 1.3 },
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
        `,
      });
      const wakeMesh = new THREE.Mesh(wakeGeo, wakeMat);
      wakeMesh.position.y = 0.55;
      root.add(clone, wakeMesh);
      root.position.set(home.x, 0, home.z);
      root.visible = i < sim.monsters.length;
      this.scene.add(root);
      this.monsterVisuals.push({ root, head, tentacles, wakeMat });
    }

    // Setup AI Rival Captain Ships (pre-allocate up to MAX_AI_CAPTAINS with distinct flag & ring colors)
    const aiRingGeo = new THREE.RingGeometry(3.2, 3.9, 24);
    aiRingGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < MAX_AI_CAPTAINS; i++) {
      const pal = AI_PALETTE[i % AI_PALETTE.length];
      const root = new THREE.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.3);
      clone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material as THREE.MeshStandardMaterial;
          if (mat && mat.name === 'TeamFlag') {
            const flagMat = mat.clone();
            flagMat.color.setHex(pal.hex);
            flagMat.emissive.setHex(pal.hex);
            flagMat.emissiveIntensity = 0.35;
            child.material = flagMat;
          } else if (mat && mat.name === 'SailCloth') {
            const sailMat = mat.clone();
            sailMat.color.setHex(0xeef2f6);
            child.material = sailMat;
          }
        }
      });
      const ringMat = new THREE.MeshBasicMaterial({
        color: pal.hex,
        transparent: true,
        opacity: 0.72,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(aiRingGeo, ringMat);
      ring.position.y = 0.35;
      root.add(clone, ring);
      root.visible = i < sim.aiCaptains.length;
      this.scene.add(root);
      this.aiShipRoots.push(root);
    }

    // Setup Peaceful Roaming Merchant Ships (distinct golden-cream sails, emerald flag, golden trade ring)
    const merchantRingGeo = new THREE.RingGeometry(3.2, 4.0, 24);
    merchantRingGeo.rotateX(-Math.PI / 2);
    const merchantRingMat = new THREE.MeshBasicMaterial({
      color: 0xffd54f,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
    });
    for (const ms of sim.merchants) {
      const root = new THREE.Group();
      const clone = shipGltf.scene.clone(true);
      clone.scale.setScalar(1.22);
      clone.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          const mat = child.material as THREE.MeshStandardMaterial;
          if (mat && mat.name === 'TeamFlag') {
            const flagMat = mat.clone();
            flagMat.color.setHex(0x2ecc71);
            flagMat.emissive.setHex(0x1abc9c);
            flagMat.emissiveIntensity = 0.38;
            child.material = flagMat;
          } else if (mat && mat.name === 'SailCloth') {
            const sailMat = mat.clone();
            sailMat.color.setHex(0xfff1c4);
            child.material = sailMat;
          }
        }
      });
      const ring = new THREE.Mesh(merchantRingGeo, merchantRingMat);
      ring.position.y = 0.35;
      root.add(clone, ring);
      root.position.set(ms.x, 0, ms.z);
      root.rotation.y = ms.yaw;
      this.scene.add(root);
      this.merchantRoots.push(root);
    }

    // Setup Dynamic Storm Zones (pre-allocate all MAX_STORMS = 6 for Competitive difficulty)
    const puffGeo = new THREE.SphereGeometry(1.0, 16, 12);
    const arrowShape = new THREE.ConeGeometry(2.4, 7.5, 4);
    arrowShape.rotateX(Math.PI / 2);

    for (let si = 0; si < MAX_STORMS; si++) {
      const s = STORM_DEFS[si];
      const group = new THREE.Group();
      group.position.set(s.orbitCenterX, 0, s.orbitCenterZ);
      group.visible = si < sim.storms.length;

      // Swirling ocean boundary ring + multi-layered choppy storm wave rings & wind-driven foam
      const ringMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        uniforms: {
          uTime: { value: 0 },
          uIntensity: { value: 0.85 },
          uFlash: { value: 0 },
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
        `,
      });
      const ringMesh = new THREE.Mesh(new THREE.RingGeometry(0.10, 1.0, 56), ringMat);
      ringMesh.rotation.x = -Math.PI / 2;
      ringMesh.scale.setScalar(s.radius);
      ringMesh.position.y = 0.62;
      group.add(ringMesh);

      // Subtle translucent wind-direction chevron floating just above water inside storm
      const windArrowMat = new THREE.MeshBasicMaterial({
        color: 0x8be2ff,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
      });
      const windArrow = new THREE.Mesh(arrowShape, windArrowMat);
      windArrow.position.y = 1.65;
      windArrow.scale.set(1.1, 0.25, 1.2);
      group.add(windArrow);

      // Volumetric, multi-layered 3D puffy storm clouds (dark slate/indigo lower base + billowing upper puffs)
      const cloudGroup = new THREE.Group();
      const upperCloudGroup = new THREE.Group();

      const cloudBaseMat = new THREE.MeshStandardMaterial({
        color: 0x1e2b44,
        emissive: 0x3b597d,
        emissiveIntensity: 0.16,
        roughness: 0.96,
        metalness: 0.04,
        transparent: true,
        opacity: 0.76,
      });
      const cloudTopMat = new THREE.MeshStandardMaterial({
        color: 0x384e70,
        emissive: 0x739bc7,
        emissiveIntensity: 0.18,
        roughness: 0.92,
        metalness: 0.04,
        transparent: true,
        opacity: 0.64,
      });

      const addCloudCluster = (
        target: THREE.Group,
        mat: THREE.MeshStandardMaterial,
        cx: number,
        cy: number,
        cz: number,
        baseRad: number,
        seed: number,
      ) => {
        // Core puffy cumulus sphere + 4 overlapping lobed puffs for true 3D volume
        const puffs: Array<[number, number, number, number, number]> = [
          [0, 0, 0, baseRad, 0.92],
          [baseRad * 0.72, -baseRad * 0.14, baseRad * 0.28, baseRad * 0.78, 0.86],
          [-baseRad * 0.68, -baseRad * 0.10, -baseRad * 0.25, baseRad * 0.82, 0.88],
          [baseRad * 0.18, baseRad * 0.42, -baseRad * 0.45, baseRad * 0.68, 1.05],
          [-baseRad * 0.25, baseRad * 0.36, baseRad * 0.52, baseRad * 0.64, 0.98],
        ];
        const rotY = seed * 1.73;
        const cosR = Math.cos(rotY);
        const sinR = Math.sin(rotY);
        for (let p = 0; p < puffs.length; p++) {
          const [ox, oy, oz, rad, yStretch] = puffs[p];
          const rx = ox * cosR - oz * sinR;
          const rz = ox * sinR + oz * cosR;
          const m = new THREE.Mesh(puffGeo, mat);
          m.position.set(cx + rx, cy + oy, cz + rz);
          m.scale.set(rad * 1.08, rad * yStretch, rad * 1.02);
          m.rotation.set(seed * 0.4 + p, rotY + p * 0.6, 0);
          target.add(m);
        }
      };

      // Lower dark storm-wall cloud bank framing the storm perimeter & mid-ring
      const baseClusterCount = 12;
      for (let c = 0; c < baseClusterCount; c++) {
        const ang = (c / baseClusterCount) * Math.PI * 2 + si * 0.4;
        const dist = s.radius * (c % 3 === 0 ? 0.50 : c % 3 === 1 ? 0.70 : 0.88);
        const rad = 4.6 + (c % 3) * 1.05;
        addCloudCluster(
          cloudGroup,
          cloudBaseMat,
          Math.cos(ang) * dist,
          17.5 + (c % 3) * 1.8,
          Math.sin(ang) * dist,
          rad,
          c + si * 7,
        );
      }

      // Upper billowing anvil/cumulus puffs (slightly higher, counter-rotating for organic motion)
      const topClusterCount = 9;
      for (let c = 0; c < topClusterCount; c++) {
        const ang = (c / topClusterCount) * Math.PI * 2 + 0.35 + si * 0.5;
        const dist = s.radius * (c % 2 === 0 ? 0.46 : 0.72);
        const rad = 4.2 + ((c + 1) % 3) * 0.95;
        addCloudCluster(
          upperCloudGroup,
          cloudTopMat,
          Math.cos(ang) * dist,
          22.2 + (c % 2) * 1.8,
          Math.sin(ang) * dist,
          rad,
          c + 31 + si * 5,
        );
      }

      group.add(cloudGroup, upperCloudGroup);

      // Dense GPU-animated slanted rain streaks inside the storm cylinder (aligned with wind direction)
      const rainGroup = new THREE.Group();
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
        // Top vertex of angled rain streak
        rainPositions[r * 6 + 0] = rx;
        rainPositions[r * 6 + 1] = streakLen;
        rainPositions[r * 6 + 2] = rz;
        // Bottom vertex of streak (slanted along local +Z wind direction)
        rainPositions[r * 6 + 3] = rx + 0.35;
        rainPositions[r * 6 + 4] = 0.0;
        rainPositions[r * 6 + 5] = rz + 1.55;
        rainSeeds[r * 2 + 0] = seed;
        rainSeeds[r * 2 + 1] = seed;
      }
      const rainGeo = new THREE.BufferGeometry();
      rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
      rainGeo.setAttribute('aSeed', new THREE.BufferAttribute(rainSeeds, 1));
      const rainMat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          uTime: { value: 0 },
          uOpacity: { value: 0.62 },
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
        `,
      });
      const rainLines = new THREE.LineSegments(rainGeo, rainMat);
      rainLines.frustumCulled = false;
      rainGroup.add(rainLines);
      group.add(rainGroup);

      // Jagged Lightning Bolt pair (flashes via opacity, always attached so zero shader recompiles)
      const boltGroup = new THREE.Group();
      const boltMat = new THREE.LineBasicMaterial({
        color: 0xe6f8ff,
        transparent: true,
        opacity: 0,
      });
      for (let b = 0; b < 2; b++) {
        const bx = (b === 0 ? -0.25 : 0.28) * s.radius;
        const bz = (b === 0 ? 0.18 : -0.22) * s.radius;
        const pts = [
          new THREE.Vector3(bx, 24, bz),
          new THREE.Vector3(bx + 2.4, 18.0, bz - 1.2),
          new THREE.Vector3(bx - 1.8, 12.2, bz + 1.5),
          new THREE.Vector3(bx + 2.1, 6.4, bz - 0.8),
          new THREE.Vector3(bx - 0.5, 0.5, bz + 0.6),
        ];
        const boltGeo = new THREE.BufferGeometry().setFromPoints(pts);
        boltGroup.add(new THREE.Line(boltGeo, boltMat));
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
        windArrow,
      });
    }
  }

  public spawnEventVfx(ev: SimEvent): void {
    if (ev.type === 'cannon') {
      // Muzzle smoke puffs
      this.burstParticles(ev.x, 2.4, ev.z, 7, this.smokeGeo, this.smokeMat, 5, 2.2, 0.7);
      if (ev.tx !== undefined && ev.tz !== undefined) {
        this.launchCannonball(ev.x, 2.2, ev.z, ev.tx, ev.tz);
      }
    } else if (ev.type === 'cannon_hit' || ev.type === 'splash') {
      this.burstParticles(ev.x, 1.4, ev.z, 10, this.sparkGeo, this.splashMat, 8.5, 9.5, 0.85);
    } else if (ev.type === 'territory_shift' || ev.type === 'coin') {
      // Punchy golden coin spark burst!
      this.burstParticles(ev.x, 3.2, ev.z, 18, this.sparkGeo, this.goldMat, 11.5, 11.0, 1.15);
    } else if (ev.type === 'trade') {
      // Peaceful trade golden coin & shimmer burst
      this.burstParticles(ev.x, 2.8, ev.z, 16, this.sparkGeo, this.goldMat, 9.5, 9.5, 1.05);
      this.burstParticles(ev.x, 3.2, ev.z, 6, this.sparkGeo, this.mysticMat, 7.0, 6.5, 0.9);
    } else if (ev.type === 'treasure_discover') {
      // Mysterious cyan-gold shimmer burst on discovery
      this.burstParticles(ev.x, 3.8, ev.z, 14, this.sparkGeo, this.mysticMat, 9.5, 6.5, 1.25);
    } else if (ev.type === 'treasure_claim') {
      // Grand golden coin & artifact spark fountain!
      this.burstParticles(ev.x, 3.4, ev.z, 34, this.sparkGeo, this.goldMat, 14.5, 10.5, 1.45);
      this.burstParticles(ev.x, 4.0, ev.z, 12, this.sparkGeo, this.mysticMat, 11.0, 7.0, 1.3);
    } else if (ev.type === 'capture') {
      this.burstParticles(ev.x, 3.2, ev.z, 26, this.sparkGeo, this.goldMat, 12.5, 10.0, 1.35);
      this.burstParticles(ev.x, 3.6, ev.z, 12, this.sparkGeo, this.mysticMat, 9.5, 7.5, 1.15);
    } else if (ev.type === 'repair') {
      this.burstParticles(ev.x, 2.2, ev.z, 6, this.sparkGeo, this.woodMat, 5.5, 8.0, 0.65);
    } else if (ev.type === 'monster') {
      this.burstParticles(ev.x, 2.0, ev.z, 12, this.sparkGeo, this.splashMat, 10.0, 9.0, 0.9);
    }
  }

  private launchCannonball(x: number, y: number, z: number, tx: number, tz: number): void {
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

  private burstParticles(
    x: number,
    y: number,
    z: number,
    count: number,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    speed: number,
    gravity: number,
    life: number,
  ): void {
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

  public syncAndUpdate(sim: GameSimulation, dt: number): void {
    this.elapsed += dt;
    this.oceanMat.uniforms.uTime.value = this.elapsed;
    this.oceanMat.uniforms.uSwellIntensity.value = sim.swellIntensity;
    (this.oceanMat.uniforms.uSwellDir.value as THREE.Vector2).set(
      Math.cos(sim.swellAngle),
      Math.sin(sim.swellAngle),
    );

    const stormUniforms = this.oceanMat.uniforms.uStorms.value as THREE.Vector4[];
    for (let i = 0; i < MAX_STORMS; i++) {
      const s = sim.storms[i];
      if (s) {
        stormUniforms[i].set(s.x, s.z, s.radius, s.intensity);
      } else {
        stormUniforms[i].set(0, 0, 1, 0);
      }
    }

    // Sync Dynamic Storm Zone 3D visuals
    for (let i = 0; i < this.stormVisuals.length; i++) {
      const vis = this.stormVisuals[i];
      const s = sim.storms[i];
      if (!s) {
        vis.group.visible = false;
        continue;
      }
      vis.group.visible = true;
      vis.group.position.set(s.x, 0, s.z);
      vis.cloudGroup.rotation.y = this.elapsed * (0.20 + i * 0.03);
      vis.cloudGroup.position.y = Math.sin(this.elapsed * 0.9 + i) * 0.7;
      vis.upperCloudGroup.rotation.y = -this.elapsed * (0.14 + i * 0.025);
      vis.upperCloudGroup.position.y = Math.cos(this.elapsed * 0.75 + i * 1.4) * 0.9;
      vis.ringMat.uniforms.uTime.value = this.elapsed + i * 1.3;
      vis.ringMat.uniforms.uIntensity.value = s.intensity;
      vis.ringMat.uniforms.uFlash.value = s.lightningFlash;
      const windRot = Math.atan2(Math.cos(s.windAngle), Math.sin(s.windAngle));
      vis.rainGroup.rotation.y = windRot;
      vis.rainMat.uniforms.uTime.value = this.elapsed + i * 0.7;
      vis.rainMat.uniforms.uOpacity.value = 0.50 + s.intensity * 0.28;
      vis.cloudBaseMat.emissiveIntensity = 0.14 + s.lightningFlash * 1.55;
      vis.cloudTopMat.emissiveIntensity = 0.16 + s.lightningFlash * 1.95;
      vis.boltMat.opacity = s.lightningFlash > 0.15 ? Math.min(1, s.lightningFlash * 1.35) : 0;
      vis.boltGroup.rotation.y = Math.floor(this.elapsed * 2.5 + i * 3) * 1.37;
      vis.windArrow.rotation.y = windRot;
    }

    // Sync player ships with realistic wave heave, pitch, roll, and sinking animation
    this.shipRoots[0].visible = true;
    this.shipRoots[1].visible = sim.playerCount === 2;
    for (let i = 0; i < sim.playerCount; i++) {
      const p = sim.players[i as 0 | 1];
      const root = this.shipRoots[i];
      const calmBob = Math.sin(this.elapsed * 2.6 + i * 1.9) * 0.18;
      root.rotation.order = 'YXZ';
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
        root.rotation.x = Math.min(0.12, p.speed * 0.0032) + p.wavePitch;
      }
    }

    // Sync Sinking Ships (defeated AI ships & dismissed escorts tilting and descending beneath the waves)
    for (let i = 0; i < this.sinkingShipVisuals.length; i++) {
      const vis = this.sinkingShipVisuals[i];
      const s = sim.sinkingShips[i];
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
      vis.root.rotation.order = 'YXZ';
      vis.root.rotation.y = s.yaw + s.rollDir * easeIn * 0.35;
      vis.root.rotation.z = s.rollDir * easeIn * 1.28;
      vis.root.rotation.x = easeIn * 0.48;
    }

    // Sync Captured Escort Fleet Ships (supports both Player and AI Captain owners)
    const activeEscorts = sim.escorts.filter((e) => e.hp > 0);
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
      vis.root.rotation.order = 'YXZ';
      vis.root.rotation.y = esc.yaw;
      vis.root.rotation.z = esc.waveRoll + Math.sin(this.elapsed * 2.0 + esc.id) * 0.04;
      vis.root.rotation.x = Math.min(0.1, esc.speed * 0.0032) + esc.wavePitch;
    }

    // Sync Target Lock-On Reticles & Focus Lines
    for (let i = 0; i < this.lockReticles.length; i++) {
      const ret = this.lockReticles[i];
      if (sim.screen !== 'playing' || i >= sim.playerCount) {
        ret.group.visible = false;
        ret.line.visible = false;
        continue;
      }
      const p = sim.players[i as 0 | 1];
      const info = sim.getLockedTargetInfo(p);
      if (!info) {
        ret.group.visible = false;
        ret.line.visible = false;
        continue;
      }
      ret.group.visible = true;
      ret.group.position.set(info.x, 0, info.z);
      ret.ring.rotation.y = this.elapsed * 1.8;
      const pulse = 1 + Math.sin(this.elapsed * 6.0) * 0.08;
      ret.ring.scale.setScalar(pulse);

      ret.line.visible = true;
      ret.linePositions[0] = p.x;
      ret.linePositions[1] = 1.4;
      ret.linePositions[2] = p.z;
      ret.linePositions[3] = info.x;
      ret.linePositions[4] = 1.4;
      ret.linePositions[5] = info.z;
      (ret.line.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    }

    // Sync AI Rival Captain Ships
    for (let i = 0; i < this.aiShipRoots.length; i++) {
      const root = this.aiShipRoots[i];
      const ai = sim.aiCaptains[i];
      if (!ai || ai.respawnTimer > 0) {
        root.visible = false;
        continue;
      }
      root.visible = true;
      const calmBob = Math.sin(this.elapsed * 2.4 + i * 1.2) * 0.17;
      root.position.set(ai.x, calmBob + ai.waveHeave, ai.z);
      root.rotation.order = 'YXZ';
      root.rotation.y = ai.yaw;
      root.rotation.z = ai.waveRoll + Math.sin(this.elapsed * 2.0 + i) * 0.04;
      root.rotation.x = Math.min(0.1, ai.speed * 0.003) + ai.wavePitch;
    }

    // Sync roaming Merchant Ships with wave rocking
    for (let i = 0; i < sim.merchants.length; i++) {
      const ms = sim.merchants[i];
      const root = this.merchantRoots[i];
      if (!root) continue;
      const calmBob = Math.sin(this.elapsed * 2.3 + i * 1.4) * 0.16;
      root.position.set(ms.x, calmBob + ms.waveHeave, ms.z);
      root.rotation.order = 'YXZ';
      root.rotation.y = ms.yaw;
      root.rotation.z = ms.waveRoll + Math.sin(this.elapsed * 1.9 + i) * 0.035;
      root.rotation.x = (ms.dwellTimer > 0 ? 0 : 0.035) + ms.wavePitch;
    }

    // Sync islands
    for (let i = 0; i < sim.islands.length; i++) {
      const isl = sim.islands[i];
      const vis = this.islandVisuals[i];
      if (!vis) continue;
      if (vis.lastOwner !== isl.owner) {
        vis.lastOwner = isl.owner;
        const hex = getOwnerColorHex(isl.owner);
        vis.flagMat.color.setHex(hex);
        vis.flagMat.emissive.setHex(hex);
        vis.dockRingMat.color.setHex(hex);
      }
      // Pulse dock ring if under raid
      if (isl.underRaidBy !== null) {
        vis.dockRingMat.opacity = 0.45 + 0.5 * Math.abs(Math.sin(this.elapsed * 8.0));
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

    // Sync Hidden Treasure Islands (position on restart, mist/shimmer shaders, looted chest state)
    for (let i = 0; i < sim.treasureIslands.length; i++) {
      const ti = sim.treasureIslands[i];
      const vis = this.treasureVisuals[i];
      if (!vis) continue;
      vis.group.position.set(ti.x, 0, ti.z);
      vis.shoreGroup.rotation.y = Math.atan2(-Math.cos(ti.dockAngle), -Math.sin(ti.dockAngle));
      vis.mistMat.uniforms.uTime.value = this.elapsed + i * 1.7;
      vis.beamMat.uniforms.uTime.value = this.elapsed + i * 2.1;

      const targetOpen = ti.looted ? 1 : 0;
      vis.lidOpenAmt += (targetOpen - vis.lidOpenAmt) * Math.min(1, dt * 5.0);
      vis.lidPivot.rotation.x = vis.lidOpenAmt * 1.15;

      if (ti.looted) {
        vis.beamMat.uniforms.uIntensity.value = Math.max(0, vis.beamMat.uniforms.uIntensity.value - dt * 1.8);
        vis.mistMat.uniforms.uOpacity.value = 0.14;
        vis.chestGlowMat.emissiveIntensity = 0.08;
        vis.chestGlowMat.color.setHex(0x6d685e);
        vis.dockRingMat.color.setHex(0x6c757d);
        vis.dockRingMat.opacity = 0.32;
        vis.floatingGem.visible = false;
      } else {
        const pulse = 0.5 + 0.5 * Math.sin(this.elapsed * 3.8 + i);
        vis.beamMat.uniforms.uIntensity.value = 0.8 + pulse * 0.35;
        vis.mistMat.uniforms.uOpacity.value = 0.42;
        vis.chestGlowMat.emissiveIntensity = 1.45 + pulse * 0.7;
        vis.chestGlowMat.color.setHex(0xffe066);
        vis.dockRingMat.color.setHex(0xffd54f);
        vis.dockRingMat.opacity = 0.55 + pulse * 0.35;
        vis.floatingGem.visible = true;
        vis.floatingGem.rotation.y = this.elapsed * 2.4 + i;
        vis.floatingGem.position.y = 5.4 + Math.sin(this.elapsed * 3.0 + i) * 0.42;
      }
    }

    // Sync articulated sea monsters (writhing tentacles, lunging head, churning water wake)
    for (let i = 0; i < this.monsterVisuals.length; i++) {
      const vis = this.monsterVisuals[i];
      const m = sim.monsters[i];
      if (!m || m.hp <= 0) {
        vis.root.visible = false;
        continue;
      }
      vis.root.visible = true;
      const surge = Math.sin(m.bobPhase) * 0.48;
      vis.root.position.set(m.x, -0.45 + surge, m.z);
      vis.root.rotation.y = m.yaw;

      const thrash = m.attackCooldown > 1.3 ? 1.85 : 1.0;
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

    // Update cannonballs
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

    // Update particles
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

    // Update cameras
    if (sim.screen === 'title') {
      const a = this.elapsed * 0.12;
      this.titleCamera.position.set(Math.cos(a) * 245, 115, Math.sin(a) * 245);
      this.titleCamera.lookAt(0, 2, 0);
    } else {
      for (let i = 0; i < sim.playerCount; i++) {
        const p = sim.players[i as 0 | 1];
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
        cam.lookAt(p.x + leadX * 0.6 + shakeX * 0.4, 1.0, p.z + leadZ * 0.6 + shakeZ * 0.4);
      }
    }
  }

  private applyViewportFog(stormIntensity: number, swellIntensity: number): void {
    const fog = this.scene.fog;
    if (!(fog instanceof THREE.FogExp2)) return;
    const t = Math.min(1, stormIntensity * 0.92 + swellIntensity * 0.16);
    this.tmpFogColor.copy(this.calmFogColor).lerp(this.stormFogColor, t);
    fog.color.copy(this.tmpFogColor);
    fog.density = 0.00125 + stormIntensity * 0.0054 + swellIntensity * 0.00055;
    (this.oceanMat.uniforms.uFogColor.value as THREE.Color).copy(fog.color);
    this.oceanMat.uniforms.uFogDensity.value = fog.density;
  }

  public render(renderer: THREE.WebGLRenderer, sim: GameSimulation, width: number, height: number): void {
    if (sim.screen === 'title') {
      this.applyViewportFog(0, 0);
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, width, height);
      this.titleCamera.aspect = width / Math.max(1, height);
      this.titleCamera.updateProjectionMatrix();
      renderer.render(this.scene, this.titleCamera);
      return;
    }

    if (sim.playerCount === 1) {
      // Single-Player Full-Screen Render (Player 1)
      this.applyViewportFog(sim.players[0].inStormIntensity, sim.swellIntensity);
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, width, height);
      this.cameras[0].aspect = width / Math.max(1, height);
      this.cameras[0].updateProjectionMatrix();
      renderer.render(this.scene, this.cameras[0]);
      return;
    }

    // Split-Screen 2-Player Render (Left = P1, Right = P2)
    const halfW = Math.floor(width * 0.5);
    const rightW = width - halfW;
    renderer.setScissorTest(true);

    // Left viewport: Player 1 (with P1 storm fog tint)
    this.applyViewportFog(sim.players[0].inStormIntensity, sim.swellIntensity);
    renderer.setViewport(0, 0, halfW, height);
    renderer.setScissor(0, 0, halfW, height);
    this.cameras[0].aspect = halfW / Math.max(1, height);
    this.cameras[0].updateProjectionMatrix();
    renderer.render(this.scene, this.cameras[0]);

    // Right viewport: Player 2 (with P2 storm fog tint)
    this.applyViewportFog(sim.players[1].inStormIntensity, sim.swellIntensity);
    renderer.setViewport(halfW, 0, rightW, height);
    renderer.setScissor(halfW, 0, rightW, height);
    this.cameras[1].aspect = rightW / Math.max(1, height);
    this.cameras[1].updateProjectionMatrix();
    renderer.render(this.scene, this.cameras[1]);

    renderer.setScissorTest(false);
  }
}
