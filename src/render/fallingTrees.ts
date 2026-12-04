/**
 * Draws the trees on their way down (game/fallingTrees.ts) and the logs lying on the ground (game/fallenLogs.ts) as
 * rigid bodies: each one is a single Group whose transform is its pose, holding one InstancedMesh of its cells in its
 * own frame. A falling tree is drawn with its real trunk and crown cells; a fallen log as its column of trunk blocks,
 * with the cut end rounded (a smaller, paler end block) so the player sees how much is left. One draw call per body.
 */
import * as THREE from 'three';
import { block as blockByKey } from '../core/registry';
import type { IWorld } from '../core/types';
import { cellLocal, tipPoint, WARN_S, type FallingTree } from '../game/fallingTrees';
import type { ParticleSpec } from './particles';
import { ParticleLook } from './particles';
import type { FallenLog } from '../game/fallenLogs';
import { poseOf } from '../game/treeBody';
import { ATLAS_GLSL, atlasDefines } from './atlas';
import { cubeGeometry } from './heldItem';
import { LightProbe } from './lightProbe';
import type { WorldUniforms } from './materials';
import { LIGHT_GLSL } from './shaders/chunk';

/** What the renderer needs from the Renderer: the scene, the camera and the world's shared shader uniforms. */
export interface TreeScene {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  readonly uniforms: WorldUniforms;
}

// Bodies are drawn with the real block textures and the light of the place they stand in, like a ground item:
// one instanced draw per block kind (trunk, crown) per body. Each cell gets its own small brightness (instanceColor).
const VERTEX = /* glsl */ `
precision highp float;
in float layer;
in float shade;
uniform vec2 uBodyLight; // x sky 0..1, y block 0..1
${LIGHT_GLSL}
out vec2 vUv;
flat out float vLayer;
out vec3 vColor;
out vec4 vFog;
void main() {
  vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
#ifdef USE_INSTANCING_COLOR
  vec3 cell = instanceColor;
#else
  vec3 cell = vec3(1.0);
#endif
  vColor = lightColor(uBodyLight.x, uBodyLight.y) * shade * cell;
  vec3 toVertex = world.xyz - cameraPosition;
  float dist = length(toVertex);
  vFog = vec4(fogColorFor(toVertex / max(dist, 0.0001)), fogFactor(dist));
  vUv = uv;
  vLayer = layer;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`;
const FRAGMENT = /* glsl */ `
precision mediump float;
${ATLAS_GLSL}
in vec2 vUv;
flat in float vLayer;
in vec3 vColor;
in vec4 vFog;
out vec4 fragColor;
void main() {
  vec4 t = atlasTexel(vUv, vLayer);
  if (t.a < 0.5) discard;
  fragColor = vec4(mix(t.rgb * vColor, vFog.rgb, vFog.a), 1.0);
}
`;

const LOG_COLOUR = new THREE.Color(0x6b4a2b);
const LEAF_COLOUR = new THREE.Color(0x3f7a32);
/** Per-species colours of the particles: oak is warm brown under bright leaves, pine is dark and reddish under blue-green needles. */
const BARK: Record<string, THREE.Color> = { oak_log: LOG_COLOUR, pine_log: new THREE.Color(0x5a3a26) };
const FOLIAGE: Record<string, THREE.Color> = { oak_log: LEAF_COLOUR, pine_log: new THREE.Color(0x2c5a3a) };
const PALE = new THREE.Color(0xd2a46a);
/** A stable 0.85..1.15 brightness for the i-th cell, so bodies read as bark and leaf clumps and not as flat slabs. */
const jitter = (i: number, salt: number): number => 0.85 + 0.3 * (((Math.imul(i + salt, 2654435761) >>> 8) & 255) / 255);
const CUBE_SCALE = 0.99;
/** The cut end is rounded: a smaller block on the tip of a fallen log. */
const CUT_END_SCALE = 0.78;
/** The notch an axe takes out of a standing trunk: it grows with each blow (blocks). */
const NOTCH_MIN = 0.16;
const NOTCH_MAX = 0.62;
const NOTCH_LIFE_S = 90;

interface Body {
  group: THREE.Group;
  meshes: THREE.InstancedMesh[];
  materials: THREE.ShaderMaterial[];
  /** What the mesh was built from: a change rebuilds it (a log's length changes when it is cut). */
  sig: string;
  /** Where a falling tree's tip was last frame: the dust puff goes there when it lands. */
  tip?: { x: number; y: number; z: number };
  /** The light the body is lit with (eased towards the probe). */
  sky: number;
  block: number;
  litAge: number;
  species: string;
}

interface Notch {
  mesh: THREE.InstancedMesh;
  x: number;
  z: number;
  /** Seconds left before it is forgotten (every blow renews it). */
  life: number;
}

export class FallingTreeRenderer {
  readonly group = new THREE.Group();
  private readonly trees = new Map<number, Body>();
  private readonly logs = new Map<number, Body>();
  private readonly notches = new Map<string, Notch>();
  private readonly geometries = new Map<string, THREE.BufferGeometry>();
  private readonly probe: LightProbe;
  private readonly basis = new THREE.Matrix4();
  private readonly local = new THREE.Matrix4();
  private readonly scale = new THREE.Matrix4();
  private readonly colour = new THREE.Color();
  private readonly notchMaterial: THREE.ShaderMaterial;
  private frame = 0;

  /** `spawn` draws a particle (the Renderer's spawnParticle); chips, leaves and dust are spawned through it. */
  constructor(private readonly view: TreeScene, world: IWorld, private readonly spawn?: (p: ParticleSpec) => void) {
    this.probe = new LightProbe(world);
    this.notchMaterial = this.makeMaterial();
    view.scene.add(this.group);
  }

  private makeMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      name: 'tree-bodies',
      glslVersion: THREE.GLSL3,
      defines: atlasDefines({ texture2: (this.view.uniforms.uAtlas2.value as THREE.DataArrayTexture | null) ?? null }),
      uniforms: { ...this.view.uniforms, uBodyLight: { value: new THREE.Vector2(1, 0) } },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      side: THREE.FrontSide,
    });
  }

  /** The unit cube of a block kind, with its own faces' textures (a log shows rings on its ends and bark on its sides). */
  private geometry(key: string): THREE.BufferGeometry {
    let g = this.geometries.get(key);
    if (!g) {
      g = cubeGeometry(blockByKey(key).layers, 1);
      this.geometries.set(key, g);
    }
    return g;
  }

  /** One frame: every falling tree and fallen log has its pose applied (built on first sight, dropped when gone). */
  update(trees: readonly FallingTree[], logs: readonly FallenLog[] = [], dt = 1 / 60): void {
    this.frame++;
    const liveTrees = new Set<number>();
    for (const tree of trees) {
      liveTrees.add(tree.id);
      let body = this.trees.get(tree.id);
      if (!body) {
        body = this.buildTree(tree);
        this.trees.set(tree.id, body);
        this.group.add(body.group);
        // The notches of the blows that felled it go with the standing tree (every struck cell of its column).
        for (const [key, n] of this.notches) if (n.x === tree.base.x && n.z === tree.base.z) this.dropNotch(key);
      }
      let state = tree.body;
      if (tree.phase === 'warning') {
        // The warning: the tree winds up (leans back a little) and shivers harder, the crown first.
        const t = Math.max(0, WARN_S - tree.warnS);
        const k = Math.min(1, t / WARN_S);
        state = { ...tree.body, theta: -0.05 * k * k + 0.028 * Math.sin(t * 46) * Math.min(1, t * 5) };
      }
      const pose = poseOf(state, tree.inertia, tree.pivot);
      setBasis(this.basis, tree.pivot.dx, tree.pivot.dz, pose.theta, pose.ox, pose.oy, pose.oz);
      body.group.matrix.copy(this.basis);
      body.tip = tipPoint(tree);
      this.light(body, tree.pivot.px, tree.pivot.py + 2, tree.pivot.pz);
    }
    // A tree that is no longer falling has landed: dust and leaves where its tip was.
    for (const [id, body] of this.trees) if (!liveTrees.has(id) && body.tip) this.landed(body.tip, body.species);
    this.prune(this.trees, liveTrees);

    const liveLogs = new Set<number>();
    for (const log of logs) {
      liveLogs.add(log.id);
      const sig = `${log.length}`;
      let body = this.logs.get(log.id);
      if (!body || body.sig !== sig) {
        if (body) this.drop(body);
        body = this.buildLog(log);
        this.logs.set(log.id, body);
        this.group.add(body.group);
      }
      setBasis(this.basis, log.dx, log.dz, log.theta, log.ox, log.oy, log.oz);
      body.group.matrix.copy(this.basis);
      this.light(body, log.ox, log.oy + 0.6, log.oz);
    }
    this.prune(this.logs, liveLogs);
    this.ageNotches(dt);
  }

  /** The body's light: probed at a point on it (a few bodies a frame at most), eased so it never pops. */
  private light(body: Body, x: number, y: number, z: number): void {
    const fresh = body.litAge < 0;
    if (fresh || (this.frame + body.meshes.length) % 20 === 0) {
      this.probe.probe(x, y, z);
      const k = fresh ? 1 : 0.35;
      body.sky += (this.probe.sky - body.sky) * k;
      body.block += (this.probe.block - body.block) * k;
      body.litAge = 0;
      for (const m of body.materials) (m.uniforms.uBodyLight.value as THREE.Vector2).set(body.sky, body.block);
    }
  }

  dispose(): void {
    for (const body of this.trees.values()) this.drop(body);
    for (const body of this.logs.values()) this.drop(body);
    for (const id of [...this.notches.keys()]) this.dropNotch(id);
    this.trees.clear();
    this.logs.clear();
    for (const g of this.geometries.values()) g.dispose();
    this.geometries.clear();
    this.notchMaterial.dispose();
    this.group.removeFromParent();
  }

  /**
   * An axe blow on a standing tree: wood chips spray off the struck face towards the chopper, a few leaves are shaken
   * out of the crown, and the face shows a pale notch that deepens with every blow. A harder blow sprays more.
   */
  chop(h: { x: number; y: number; z: number; left: number; total: number; pine: boolean; top: number; fromX: number; fromZ: number }): void {
    const bark = h.pine ? BARK.pine_log : BARK.oak_log;
    const leaf = h.pine ? FOLIAGE.pine_log : FOLIAGE.oak_log;
    // Which side of the log the player is on: the notch and the chips go that way.
    const ux = h.fromX - (h.x + 0.5);
    const uz = h.fromZ - (h.z + 0.5);
    const alongX = Math.abs(ux) > Math.abs(uz);
    const nx = alongX ? Math.sign(ux) || 1 : 0;
    const nz = alongX ? 0 : Math.sign(uz) || 1;
    const progress = 1 - h.left / Math.max(1, h.total);
    this.setNotch(h, nx, nz, progress);
    if (!this.spawn) return;
    const n = 6 + Math.round(6 * progress);
    for (let i = 0; i < n; i++) {
      const spread = (i / n - 0.5) * 1.4;
      const tx = -nz * spread;
      const tz = nx * spread;
      const pale = i % 3 === 0;
      const c = pale ? PALE : bark;
      this.spawn({
        x: h.x + 0.5 + nx * 0.5 + tx * 0.3, y: h.y + 0.35 + (i % 4) * 0.14, z: h.z + 0.5 + nz * 0.5 + tz * 0.3,
        vx: nx * (1.4 + (i % 3) * 0.5) + tx * 1.2, vy: 1.4 + (i % 3) * 0.5, vz: nz * (1.4 + (i % 3) * 0.5) + tz * 1.2,
        life: 0.7, size: pale ? 0.09 : 0.11, sizeEnd: 0.05,
        r: c.r, g: c.g, b: c.b, r2: c.r * 0.8, g2: c.g * 0.8, b2: c.b * 0.8, alpha: 1,
        gravity: 9, drag: 0.4, look: ParticleLook.Puff, fog: 0.2,
      });
    }
    // Leaves drift down from the real crown (the top of the trunk), a few more as the tree gets close to going.
    const leaves = 4 + Math.round(6 * progress);
    for (let i = 0; i < leaves; i++) {
      const a = i * 2.4;
      const r = 0.6 + (i % 4) * 0.7;
      this.spawn({
        x: h.x + 0.5 + Math.cos(a) * r, y: h.top + 0.5 + (i % 3) * 0.6, z: h.z + 0.5 + Math.sin(a) * r,
        vx: Math.cos(a) * 0.3, vy: -0.2, vz: Math.sin(a) * 0.3,
        life: 2.2, size: 0.13, sizeEnd: 0.1,
        r: leaf.r * jitter(i, 3), g: leaf.g * jitter(i, 3), b: leaf.b * jitter(i, 3), r2: leaf.r * 0.7, g2: leaf.g * 0.7, b2: leaf.b * 0.7, alpha: 1,
        gravity: 1.6, drag: 1.1, look: ParticleLook.Puff, fog: 0.2,
      });
    }
  }

  /** An axe cut on a fallen log: a spray of pale sawdust and bark from the cut end. */
  cut(c: { x: number; y: number; z: number; pine: boolean; gone: boolean }): void {
    if (!this.spawn) return;
    const bark = c.pine ? BARK.pine_log : BARK.oak_log;
    const n = c.gone ? 16 : 9;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const wood = i % 2 === 0;
      const col = wood ? PALE : bark;
      this.spawn({
        x: c.x + Math.cos(a) * 0.25, y: c.y + 0.1, z: c.z + Math.sin(a) * 0.25,
        vx: Math.cos(a) * 1.5, vy: 1.3 + (i % 3) * 0.4, vz: Math.sin(a) * 1.5,
        life: 0.65, size: 0.1, sizeEnd: 0.04,
        r: col.r, g: col.g, b: col.b, r2: col.r * 0.8, g2: col.g * 0.8, b2: col.b * 0.8, alpha: 1,
        gravity: 9, drag: 0.5, look: ParticleLook.Puff, fog: 0.2,
      });
    }
  }

  /** The notch on the struck face: a pale textured slab (the log's cut end) sunk into the bark, deeper with each blow. */
  private setNotch(h: { x: number; y: number; z: number; pine: boolean }, nx: number, nz: number, progress: number): void {
    const key = `${h.x},${h.y},${h.z}`;
    let n = this.notches.get(key);
    if (!n) {
      // Freshly sawn boards: pale wood against the dark bark.
      const mesh = new THREE.InstancedMesh(this.geometry('plank'), this.notchMaterial, 1);
      mesh.frustumCulled = false;
      mesh.setColorAt(0, this.colour.setRGB(1.1, 1.1, 1.1));
      this.group.add(mesh);
      n = { mesh, x: h.x, z: h.z, life: NOTCH_LIFE_S };
      this.notches.set(key, n);
    }
    n.life = NOTCH_LIFE_S;
    const w = NOTCH_MIN + (NOTCH_MAX - NOTCH_MIN) * Math.min(1, progress);
    // A slab of the log's end texture lying against the face: wide across the face, thin in depth, a little proud of it.
    const sx = nx !== 0 ? 0.06 : w;
    const sz = nz !== 0 ? 0.06 : w;
    const sy = 0.12 + 0.3 * Math.min(1, progress);
    this.local.makeTranslation(h.x + 0.5 + nx * 0.5, h.y + 0.5 - 0.15 + (progress > 0.5 ? 0 : 0.05), h.z + 0.5 + nz * 0.5);
    this.local.multiply(this.scale.makeScale(sx, sy, sz));
    n.mesh.setMatrixAt(0, this.local);
    n.mesh.instanceMatrix.needsUpdate = true;
    if (n.mesh.instanceColor) n.mesh.instanceColor.needsUpdate = true;
    this.probe.probe(h.x + 0.5, h.y + 0.5, h.z + 0.5);
    (this.notchMaterial.uniforms.uBodyLight.value as THREE.Vector2).set(this.probe.sky, this.probe.block);
  }

  private ageNotches(dt: number): void {
    for (const [key, n] of this.notches) {
      n.life -= dt;
      if (n.life <= 0) this.dropNotch(key);
    }
  }

  private dropNotch(key: string): void {
    const n = this.notches.get(key);
    if (!n) return;
    this.group.remove(n.mesh);
    this.notches.delete(key);
  }

  /** A puff of dust, a scatter of leaves and chips where a felled tree hits the ground. */
  private landed(at: { x: number; y: number; z: number }, species: string): void {
    if (!this.spawn) return;
    const leaf = FOLIAGE[species] ?? LEAF_COLOUR;
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2 + (i % 3) * 0.4;
      const speed = 1.4 + (i % 4) * 0.55;
      this.spawn({
        x: at.x + Math.cos(a) * 0.4, y: at.y + 0.2, z: at.z + Math.sin(a) * 0.4,
        vx: Math.cos(a) * speed, vy: 0.9 + (i % 3) * 0.5, vz: Math.sin(a) * speed,
        life: 1.1, size: 0.3, sizeEnd: 1.3,
        r: 0.74, g: 0.68, b: 0.56, r2: 0.6, g2: 0.55, b2: 0.48, alpha: 0.55,
        gravity: 2, drag: 1.4, look: ParticleLook.Puff, fog: 0.6,
      });
    }
    for (let i = 0; i < 12; i++) {
      const a = i * 2.2;
      this.spawn({
        x: at.x + Math.cos(a) * 0.6, y: at.y + 0.5, z: at.z + Math.sin(a) * 0.6,
        vx: Math.cos(a) * 1.8, vy: 2.2 + (i % 3) * 0.7, vz: Math.sin(a) * 1.8,
        life: 1.6, size: 0.14, sizeEnd: 0.1,
        r: leaf.r * jitter(i, 9), g: leaf.g * jitter(i, 9), b: leaf.b * jitter(i, 9), r2: leaf.r * 0.7, g2: leaf.g * 0.7, b2: leaf.b * 0.7, alpha: 1,
        gravity: 3, drag: 0.9, look: ParticleLook.Puff, fog: 0.2,
      });
    }
  }

  private prune(map: Map<number, Body>, live: Set<number>): void {
    for (const [id, body] of map) {
      if (live.has(id)) continue;
      this.drop(body);
      map.delete(id);
    }
  }

  private drop(body: Body): void {
    this.group.remove(body.group);
    for (const m of body.meshes) m.dispose();
    for (const m of body.materials) m.dispose();
  }

  private wrap(meshes: THREE.InstancedMesh[], sig: string, species: string): Body {
    const group = new THREE.Group();
    const materials: THREE.ShaderMaterial[] = [];
    for (const m of meshes) {
      group.add(m);
      materials.push(m.material as THREE.ShaderMaterial);
    }
    group.matrixAutoUpdate = false;
    return { group, meshes, materials, sig, sky: 1, block: 0, litAge: -1, species };
  }

  /** An InstancedMesh of `count` cells of one block kind with its own material (its own light). */
  private mesh(key: string, count: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.geometry(key), this.makeMaterial(), Math.max(1, count));
    mesh.count = count;
    mesh.frustumCulled = false;
    return mesh;
  }

  private finish(mesh: THREE.InstancedMesh): void {
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  private buildTree(tree: FallingTree): Body {
    const leafKey = tree.logKey.replace(/_log$/, '_leaves');
    const wood = this.mesh(tree.logKey, tree.trunk.length);
    const crown = this.mesh(leafKey, tree.leaves.length);
    const put = (mesh: THREE.InstancedMesh, cells: readonly { x: number; y: number; z: number }[], bright: (i: number) => number): void => {
      cells.forEach((c, i) => {
        const l = cellLocal(c as never, tree.pivot);
        this.local.makeTranslation(l.lat, l.a, l.s);
        this.local.multiply(this.scale.makeScale(CUBE_SCALE, CUBE_SCALE, CUBE_SCALE));
        mesh.setMatrixAt(i, this.local);
        const b = bright(i);
        mesh.setColorAt(i, this.colour.setRGB(b, b, b));
      });
      this.finish(mesh);
    };
    put(wood, tree.trunk, (i) => (i % 2 === 0 ? 1.05 : 0.93));
    put(crown, tree.leaves, (i) => jitter(i, 7));
    return this.wrap([wood, crown], `tree${tree.trunk.length}/${tree.leaves.length}`, tree.logKey);
  }

  private buildLog(log: FallenLog): Body {
    const wood = this.mesh(log.logKey, log.length);
    for (let i = 0; i < log.length; i++) {
      const tip = i === log.length - 1;
      this.local.makeTranslation(0, i + 0.5, 0);
      const k = tip ? CUT_END_SCALE : CUBE_SCALE;
      this.local.multiply(this.scale.makeScale(k, k, k));
      wood.setMatrixAt(i, this.local);
      const b = tip ? 1.15 : i % 2 === 0 ? 1.05 : 0.93;
      wood.setColorAt(i, this.colour.setRGB(b, b, b));
    }
    this.finish(wood);
    return this.wrap([wood], `${log.length}`, log.logKey);
  }
}

/**
 * The body's world matrix: the rod's frame. Lateral = (-dz, 0, dx); up the rod = (dx sin, cos, dz sin); along the fall
 * at rest = (dx cos, -sin, dz cos) (the in-plane normal), so a cell at (lat, a, s) lands where the physics says.
 */
export function setBasis(out: THREE.Matrix4, dx: number, dz: number, theta: number, ox: number, oy: number, oz: number): THREE.Matrix4 {
  const sn = Math.sin(theta);
  const cs = Math.cos(theta);
  const xb = new THREE.Vector3(-dz, 0, dx);
  const yb = new THREE.Vector3(dx * sn, cs, dz * sn);
  const zb = new THREE.Vector3(dx * cs, -sn, dz * cs);
  out.makeBasis(xb, yb, zb);
  out.setPosition(ox, oy, oz);
  return out;
}
