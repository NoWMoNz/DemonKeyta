import Phaser from 'phaser';
import { DEPTH, SOLID_TILES, T, TILE, WORLD_ZOOM, TEXT_COLORS, FONT } from '../game/constants';
import { STAGES, StageDef } from '../data/stages';
import { ENEMIES, EnemyId } from '../data/enemies';
import { WEAPONS, WeaponId, CHEST_POOL, RARITY_COLOR } from '../data/weapons';
import { NOTES, BOSS_INTRO, QUEEN_PREFIGHT, QUEEN_PHASE2, QUEEN_PHASE3, Line } from '../data/story';
import { Player, RemoteState } from '../entities/Player';
import { Enemy } from '../entities/Enemy';
import { DemonQueen } from '../entities/DemonQueen';
import { Bullet, BulletOpts } from '../entities/Projectile';
import { generateDungeon, Dungeon, Room } from '../systems/DungeonGenerator';
import { Fx } from '../systems/Fx';
import { Input } from '../systems/InputState';
import { RunState, newRun, Progress } from '../systems/ProgressionSystem';
import { Audio, SfxName } from '../audio/AudioEngine';
import type { TrackId } from '../audio/music';
import { RNG } from '../utils/rng';
import { dist, pointToRay } from '../utils/math';
import { wait, isTouchDevice } from '../utils/helpers';
import { fontStyle, setTextAuto } from '../ui/thai';
import { Cheat } from '../systems/Cheat';
import { Net } from '../net/Net';
import { Coop } from '../net/Coop';
import { MirrorHost, MirrorGuest, Snapshot } from '../net/Mirror';
import type { HUDScene } from './HUDScene';

interface Interactable {
  x: number;
  y: number;
  label: string;
  labelColor?: string;
  sprite: Phaser.GameObjects.Image;
  extra?: Phaser.GameObjects.GameObject[];
  onInteract: (p: Player) => void;
  enabled: boolean;
  /** notes are read on each screen by itself in co-op */
  note?: boolean;
}

interface Pickup {
  sprite: Phaser.GameObjects.Image;
  kind: 'heart' | 'rage' | 'haste' | 'shield';
  t: number;
  glow: Phaser.GameObjects.Image;
  shadow: Phaser.GameObjects.Image;
}

/** solo: one hero. host: runs the world for both heroes. guest: draws the host's world, moves its own hero. */
export type GameMode = 'solo' | 'host' | 'guest';

/** What the partner screen needs to know about the other hero. */
export interface PartnerInfo { x: number; y: number; hp: number; maxHp: number; armor: number; maxArmor: number; dead: boolean; tex: string }

/** Game state sent with every snapshot (host -> guest). */
interface NetState {
  c: number; // cutscene
  r2: RunState; // guest hero's run (authoritative copy)
  b2: number[]; // guest hero buffs: rage, haste, shield (ms)
  i2: number; // guest hero invulnerability (ms)
  sh: number; // guest hero ms since last hit
  d2: number; // guest hero is down
  p1: number[]; // host hero: x, y, hp, maxHp, armor, maxArmor, down
  boss: (number | string)[] | 0; // hp, maxHp, id
  rm: string; // room flags
  ar: number; // active (locked) room
  pr: (string | number)[] | 0; // interact prompt for the guest hero: label, color, x, y
  en: number[][]; // enemies: x, y, hp%, bar width, elite, show bar
}

const SNAP_MS = 50;
const SEND_MS = 33;
const REVIVE_MS = 2200;
const NO_FORWARD = new Set<SfxName>(['step', 'text', 'textQueen', 'textLover', 'click', 'hover']);

export class GameScene extends Phaser.Scene {
  stageIndex = 0;
  stage!: StageDef;
  mode: GameMode = 'solo';
  /** number of heroes in this run (1 or 2) */
  heroCount = 1;
  /** runs[0] = player 1 (host), runs[1] = player 2 (guest) */
  runs: RunState[] = [];
  /** the run of the hero on this screen */
  run!: RunState;
  dungeon!: Dungeon;
  layer!: Phaser.Tilemaps.TilemapLayer;
  /** heroes simulated on this screen (the guest only has its own) */
  players: Player[] = [];
  /** the hero on this screen */
  player!: Player;
  enemies!: Phaser.Physics.Arcade.Group;
  pBullets!: Phaser.Physics.Arcade.Group;
  eBullets!: Phaser.Physics.Arcade.Group;
  fx!: Fx;
  cutscene = false;
  /** co-op pause menu open: the world keeps running but this hero stands still */
  inputBlocked = false;
  currentRoom: Room | null = null;
  activeRoom: Room | null = null;
  bossTarget: Enemy | null = null;
  queen: DemonQueen | null = null;
  seed = 0;
  private rng = new RNG();
  private interactables: Interactable[] = [];
  private pickups: Pickup[] = [];
  private prompt!: Phaser.GameObjects.Text;
  private hpBars!: Phaser.GameObjects.Graphics;
  private wavesLeft = 0;
  private waveIndex = 0;
  private pendingSpawns = 0;
  private waveDelay = 0;
  private roomOrder = 0;
  private ending = false;
  private toBoss = false;
  private cheatUntil = 0;
  private voidLayers: { layer: Phaser.GameObjects.TileSprite; k: number; drift?: number }[] = [];
  private keys!: Record<string, Phaser.Input.Keyboard.Key>;
  private ambient: Phaser.GameObjects.Particles.ParticleEmitter | null = null;
  // ---- online co-op
  mirror: MirrorHost | null = null;
  private world: MirrorGuest | null = null;
  private netOff: (() => void)[] = [];
  private guestReady = false;
  private snapTimer = 0;
  private sendTimer = 0;
  private netSfxMuted = 0;
  private p2Use = false;
  private p2Prompt: Interactable | null = null;
  private downMarks = new Map<Player, { heart: Phaser.GameObjects.Image; ring: Phaser.GameObjects.Image; t: number }>();
  /** guest: latest state from the host */
  private net: NetState | null = null;
  private lastActive = -1;
  private remoteLines: Line[] = [];
  private resyncAt = 0;

  constructor() { super('Game'); }

  init(data: { run?: RunState; run2?: RunState; toBoss?: boolean; seed?: number }) {
    this.mode = Coop.active && data.run2 ? (Coop.isHost ? 'host' : 'guest') : 'solo';
    const run = data.run ?? newRun();
    this.runs = this.mode === 'solo' ? [run] : [run, data.run2!];
    this.heroCount = this.runs.length;
    this.run = this.mode === 'guest' ? this.runs[1] : this.runs[0];
    this.seed = data.seed ?? ((Math.random() * 0xffffffff) >>> 0);
    this.rng = new RNG(this.seed);
    this.toBoss = !!data.toBoss;
    this.stageIndex = this.runs[0].stage;
    this.stage = STAGES[this.stageIndex];
    this.cutscene = false;
    this.inputBlocked = false;
    this.currentRoom = null;
    this.activeRoom = null;
    this.bossTarget = null;
    this.queen = null;
    this.interactables = [];
    this.pickups = [];
    this.players = [];
    this.pendingSpawns = 0;
    this.wavesLeft = 0;
    this.roomOrder = 0;
    this.ending = false;
    this.mirror = null;
    this.world = null;
    this.netOff = [];
    this.guestReady = false;
    this.p2Use = false;
    this.p2Prompt = null;
    this.downMarks = new Map();
    this.net = null;
    this.lastActive = -1;
    Input.reset();
  }

  get hud() { return this.scene.get('HUD') as HUDScene; }
  get coop() { return this.mode !== 'solo'; }
  get isGuest() { return this.mode === 'guest'; }
  private get anyAlive() { return this.players.some((p) => p.alive); }

  create() {
    const guest = this.isGuest, host = this.mode === 'host';
    if (this.mode === 'solo' && !this.toBoss) {
      Progress.checkpoint(this.run);
      Progress.bossCheckpoint(null);
    }
    if (host && !this.toBoss) Coop.checkpoint(this.runs);
    this.cameras.main.setBackgroundColor(this.stage.bg);
    this.fx = new Fx(this);
    if (host) {
      this.mirror = new MirrorHost(this);
      this.fx.net = this.mirror;
    }
    if (guest) this.world = new MirrorGuest(this);

    // ---------------- dungeon & tilemap (identical on both screens: same seed) ----------------
    this.dungeon = generateDungeon(this.stage, this.rng);
    const d = this.dungeon;
    const map = this.make.tilemap({ data: d.tiles, tileWidth: TILE, tileHeight: TILE });
    const ts = map.addTilesetImage(`tiles_${this.stageIndex}`, `tiles_${this.stageIndex}`, TILE, TILE, 0, 0)!;
    this.layer = map.createLayer(0, ts, 0, 0)!;
    this.layer.setCollision(SOLID_TILES);
    this.layer.setDepth(DEPTH.FLOOR);
    this.statics(() => this.buildVoid());
    // soft shadows cast by walls/obstacles onto the floor (light comes from the top-left)
    const shades = this.add.blitter(0, 0, 'wallshade').setDepth(DEPTH.FLOOR + 0.5);
    const sides = this.add.blitter(0, 0, 'sideshade').setDepth(DEPTH.FLOOR + 0.5);
    const solid = (t: number | undefined) => t !== undefined && t !== T.VOID && (SOLID_TILES as number[]).includes(t);
    for (let y = 1; y < d.h; y++) {
      for (let x = 1; x < d.w; x++) {
        const t = d.tiles[y][x];
        if (t === T.VOID || solid(t)) continue;
        if (solid(d.tiles[y - 1][x])) shades.create(x * TILE, y * TILE);
        if (solid(d.tiles[y][x - 1])) sides.create(x * TILE, y * TILE);
      }
    }
    this.physics.world.setBounds(0, 0, d.w * TILE, d.h * TILE);

    // ---------------- groups ----------------
    this.enemies = this.physics.add.group({ runChildUpdate: true });
    this.pBullets = this.physics.add.group({ classType: Bullet, maxSize: 260, runChildUpdate: true });
    this.eBullets = this.physics.add.group({ classType: Bullet, maxSize: 600, runChildUpdate: true });
    this.statics(() => this.decorate());

    // ---------------- heroes ----------------
    const sr = d.start;
    const sx = sr.cx * TILE + 8, sy = (sr.cy + 1) * TILE + 8;
    if (this.mode === 'solo') this.players = [new Player(this, sx, sy, this.runs[0])];
    else if (host) {
      const p1 = new Player(this, sx - 10, sy, this.runs[0], 0, 'local');
      // the guest draws its own hero: don't replicate this copy
      const p2 = this.mirror!.quiet(() => new Player(this, sx + 10, sy, this.runs[1], 1, 'remote'));
      this.players = [p1, p2];
    } else this.players = [new Player(this, sx + 10, sy, this.runs[1], 1, 'proxy')];
    this.player = this.players.find((p) => p.kind !== 'remote')!;
    sr.visited = true; sr.discovered = true;
    if (this.toBoss) {
      // "Retry boss": skip straight to the boss door with earlier rooms already cleared
      for (const r of d.rooms) {
        r.discovered = true;
        if (r.type === 'combat') { r.cleared = true; r.visited = true; }
      }
      const b = d.boss;
      const door = b.doors[1] ?? b.doors[0];
      const ox = door.x < b.x0 ? -2 : door.x > b.x1 ? 2 : 0;
      const oy = door.y < b.y0 ? -2 : door.y > b.y1 ? 2 : 0;
      const bx = (door.x + ox) * TILE + 8, by = (door.y + oy) * TILE + 8;
      for (const p of this.players) {
        const off = this.coop ? (p.index ? 8 : -8) : 0; // side by side in front of the door
        p.setPosition(bx + (oy ? off : 0), by + (ox ? off : 0));
      }
    }
    sr.links.forEach((id) => (d.rooms[id].discovered = true));

    // ---------------- physics ----------------
    for (const p of this.players) if (p.kind !== 'remote') this.physics.add.collider(p, this.layer);
    if (!guest) {
      this.physics.add.collider(this.enemies, this.layer);
      this.physics.add.collider(this.enemies, this.enemies);
      this.physics.add.collider(this.pBullets, this.layer, (b) => this.bulletWall(b as Bullet));
      this.physics.add.collider(this.eBullets, this.layer, (b) => this.bulletWall(b as Bullet), (b) => !(b as Bullet).noWall);
      this.physics.add.overlap(this.pBullets, this.enemies, (b, e) => this.bulletHitEnemy(b as Bullet, e as Enemy));
      for (const p of this.players) {
        this.physics.add.overlap(p, this.eBullets, (_p, b) => this.bulletHitPlayer(p, b as Bullet));
        this.physics.add.overlap(p, this.enemies, (_p, e) => {
          const en = e as Enemy;
          if (en.canContact) p.hurt(en.def.contact, en.x, en.y);
        });
      }
    }

    // ---------------- camera ----------------
    const cam = this.cameras.main;
    cam.setZoom(WORLD_ZOOM);
    cam.setBounds(0, 0, d.w * TILE, d.h * TILE);
    cam.startFollow(this.player, true, 0.14, 0.14);
    cam.fadeIn(500);

    this.statics(() => {
      this.prompt = this.add.text(0, 0, '', { fontFamily: FONT, fontSize: '8px', color: TEXT_COLORS.white, stroke: '#000', strokeThickness: 3 })
        .setOrigin(0.5, 1).setScale(0.5).setDepth(DEPTH.TEXT).setVisible(false);
      this.hpBars = this.add.graphics().setDepth(DEPTH.TEXT - 1);
      this.setupAmbient();
    });
    this.setupInput();

    // ---------------- HUD ----------------
    if (this.scene.isActive('HUD')) this.scene.stop('HUD');
    this.scene.launch('HUD');
    this.time.delayedCall(60, () => this.hud.showStageTitle(this.stage.subtitle, this.stage.name));
    Audio.playMusic(this.stage.music);

    if (host) this.setupHostNet();
    if (guest) this.setupGuestNet();
    this.events.once('shutdown', () => {
      this.ambient?.destroy();
      this.netOff.forEach((f) => f());
      this.netOff = [];
      Audio.onSfx = null;
      Audio.onMusic = null;
    });
  }

  /** Scenery that both screens build on their own (not replicated). */
  private statics<T>(fn: () => T): T { return this.mirror ? this.mirror.quiet(fn) : fn(); }
  /** Things that must be replicated even while building scenery (chests, the Queen...). */
  private dynamic<T>(fn: () => T): T { return this.mirror ? this.mirror.track(fn) : fn(); }

  // =====================================================================
  // ONLINE CO-OP
  // =====================================================================
  private setupHostNet() {
    const p2 = this.players[1];
    const on = (t: string, h: (d: never) => void) => this.netOff.push(Net.on(t, h as (d: unknown) => void));
    on('p2', (st: RemoteState) => { if (st.seq >= p2.tpSeq) p2.remote = st; });
    on('act', ([a, v]: [string, number]) => {
      if (a === 'atk') p2.remoteAttack(v);
      else if (a === 'swap') p2.swapWeapon();
      else if (a === 'use') this.p2Use = true;
      else if (a === 'dlgAdv') this.hud.dialogue.advance();
    });
    on('ready', (seed: number) => {
      if (seed !== this.seed) return;
      this.guestReady = true;
      this.mirror!.resync();
      this.mirror!.dropEvents(); // effects from before the guest was ready are stale
      // let a late guest catch up on a running boss fight
      if (this.bossTarget) this.mirror!.event('boss', this.bossTarget.def.name);
    });
    on('resync', () => this.mirror!.resync());
    Audio.onSfx = (name) => { if (!this.netSfxMuted && !NO_FORWARD.has(name)) this.mirror?.event('sfx', name); };
    Audio.onMusic = (id) => this.mirror?.event('mus', id);
    this.netOff.push(Coop.onLostPartner(() => {
      if (!this.scene.isActive() && !this.scene.isPaused()) return false;
      this.dropPartner();
      return true;
    }));
  }

  private setupGuestNet() {
    const on = (t: string, h: (d: never) => void) => this.netOff.push(Net.on(t, h as (d: unknown) => void));
    on('snap', (s: Snapshot) => this.applySnapshot(s));
    on('upg', () => {
      // the host walked into the portal: pick our own perk
      this.cutscene = true;
      this.scene.pause();
      this.scene.launch('Upgrade', { run: this.run });
    });
    Net.send('ready', this.seed);
  }

  /** The partner disconnected: the host keeps playing alone. */
  private dropPartner() {
    const p2 = this.players[1];
    if (!p2) return;
    this.downMarks.get(p2)?.heart.destroy();
    this.downMarks.get(p2)?.ring.destroy();
    this.downMarks.delete(p2);
    p2.destroy();
    this.players = [this.players[0]];
    this.mode = 'solo';
    this.mirror = null;
    this.fx.net = null;
    Audio.onSfx = null;
    Audio.onMusic = null;
    this.hud.toast('คู่หูหลุดการเชื่อมต่อ', TEXT_COLORS.red, 'เล่นต่อคนเดียวได้เลย');
    if (this.players[0].dead) this.onPlayerDeath(this.players[0]);
  }

  /** Host: queue an event for the guest (no-op otherwise). */
  private send(...ev: unknown[]) { this.mirror?.event(...ev); }

  /** Guest: send an action of our hero to the host. */
  proxyAction(a: 'atk' | 'swap' | 'use' | 'dlgAdv', v?: number) { Net.send('act', [a, v ?? 0]); }

  /** Run fn without forwarding its sounds to the guest. */
  withoutNetSfx(fn: () => void) {
    this.netSfxMuted++;
    try { fn(); } finally { this.netSfxMuted--; }
  }

  /** Screen shake felt only by the hero who caused it. */
  shakeFor(p: Player, intensity: number, duration: number) {
    if (p.kind === 'remote') this.send('fx', 'shake', [intensity, duration]);
    else this.fx.local(() => this.fx.shake(intensity, duration));
  }

  /** Hit feedback for the hero who got hurt (their own screen only). */
  playerHurtFeedback(p: Player, kx: number, ky: number, real: boolean) {
    if (p.kind === 'remote') { this.send('hurt', Math.round(kx), Math.round(ky), real ? 1 : 0); return; }
    if (real) {
      this.fx.local(() => this.fx.shake(0.008, 160));
      this.events.emit('player-hurt');
    }
  }

  /** A toast for everyone (target null) or for one hero's screen. */
  toast(target: Player | null, title: string, color: string = TEXT_COLORS.white, sub?: string) {
    if (!target || target.kind !== 'remote') this.hud.toast(title, color, sub);
    if (!target || target.kind === 'remote') this.send('toast', title, color, sub ?? '');
  }

  private camPan(x: number, y: number, ms: number) {
    this.cameras.main.pan(x, y, ms, 'Sine.easeInOut');
    this.send('cam', 'pan', x, y, ms);
  }

  private camFollow() {
    this.cameras.main.startFollow(this.player, true, 0.14, 0.14);
    this.send('cam', 'follow');
  }

  private camStop() {
    this.cameras.main.stopFollow();
    this.send('cam', 'stop');
  }

  /** Shared cutscene dialogue: both screens show the same line, either player can advance. */
  private async story(lines: Line[]) {
    if (this.mode !== 'host') { await this.hud.dialogue.play(lines); return; }
    this.send('dlg', lines);
    this.hud.dialogue.onLine = (i) => this.send('dlgLine', i);
    await this.hud.dialogue.play(lines);
    this.hud.dialogue.onLine = null;
    this.send('dlgEnd');
  }

  private showBoss(name: string) {
    this.hud.showBossBar(name);
    this.send('boss', name);
  }

  private hideBoss() {
    this.hud.hideBossBar();
    this.send('bossHide');
  }

  private teleport(p: Player, x: number, y: number) {
    this.fx.puff(p.x, p.y, 5, 0xc0a0ff);
    p.setPosition(x, y);
    p.vx = p.vy = 0;
    this.fx.puff(x, y, 5, 0xc0a0ff);
    if (p.kind === 'remote') {
      p.tpSeq++;
      p.remote = null;
      this.send('tp', Math.round(x), Math.round(y), p.tpSeq);
    }
  }

  /** Bring heroes who stayed outside into the room that just locked. */
  private gather(room: Room, trigger: Player) {
    for (const p of this.players) {
      if (p === trigger || this.roomAt(p.x, p.y) === room) continue;
      const dir = Math.sign(room.cx * TILE - trigger.x) || 1;
      this.teleport(p, trigger.x + dir * 12, trigger.y);
    }
  }

  private roomAt(x: number, y: number) {
    const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE);
    return this.dungeon.rooms.find((r) => tx >= r.x0 && tx <= r.x1 && ty >= r.y0 && ty <= r.y1) ?? null;
  }

  /** Info about the other hero, for the HUD. */
  partnerInfo(): PartnerInfo | null {
    if (this.mode === 'host') {
      const p = this.players[1];
      if (!p) return null;
      const r = p.run;
      return { x: p.x, y: p.y, hp: r.hp, maxHp: r.maxHp, armor: r.armor, maxArmor: r.maxArmor, dead: p.dead, tex: p.tex };
    }
    if (this.mode === 'guest' && this.net) {
      const [x, y, hp, maxHp, armor, maxArmor, down] = this.net.p1;
      return { x, y, hp, maxHp, armor, maxArmor, dead: !!down, tex: 'hero' };
    }
    return null;
  }

  private netState(): NetState {
    const p1 = this.players[0], p2 = this.players[1];
    const flags = this.dungeon.rooms.map((r) => String.fromCharCode(48 + (r.discovered ? 1 : 0) + (r.visited ? 2 : 0) + (r.cleared ? 4 : 0))).join('');
    const pr = this.p2Prompt;
    const boss = this.bossTarget;
    return {
      c: this.cutscene ? 1 : 0,
      r2: p2.run,
      b2: [Math.round(p2.buffs.rage), Math.round(p2.buffs.haste), Math.round(p2.buffs.shield)],
      i2: Math.round(Math.max(0, p2.invuln)),
      sh: Math.round(Math.min(p2.sinceHit, 99999)),
      d2: p2.dead ? 1 : 0,
      p1: [Math.round(p1.x), Math.round(p1.y), p1.run.hp, p1.run.maxHp, p1.run.armor, p1.run.maxArmor, p1.dead ? 1 : 0],
      boss: boss ? [Math.max(0, Math.round(boss.hp)), Math.round(boss.maxHp), boss.def.id] : 0,
      rm: flags,
      ar: this.activeRoom ? this.activeRoom.id : -1,
      pr: pr ? [pr.label, pr.labelColor ?? TEXT_COLORS.white, Math.round(pr.x), Math.round(pr.y)] : 0,
      en: this.liveEnemies().filter((e) => e.state !== 'spawn' && !(e instanceof DemonQueen && !e.engaged)).map((e) => [
        Math.round(e.x), Math.round(e.y), Math.round((e.hp / e.maxHp) * 100), Math.round(14 * Math.max(1, e.baseScale)),
        e.elite ? 1 : 0, !e.def.boss && e.hp < e.maxHp ? Math.round(e.y - e.displayHeight / 2 - 5) : 0,
      ]),
    };
  }

  // ------------------------------------------------------------------ guest side
  private applySnapshot(snap: Snapshot) {
    if (snap.s !== this.seed || !this.world || !this.scene.isActive()) return;
    this.world.apply(snap);
    if (this.world.missing && this.time.now > this.resyncAt) {
      this.world.missing = false;
      this.resyncAt = this.time.now + 1000;
      Net.send('resync');
    }
    for (const ev of snap.ev) this.guestEvent(ev);
    const g = snap.g as NetState | null;
    if (!g) return;
    this.net = g;
    this.cutscene = !!g.c;
    // our hero's numbers are decided by the host
    const p = this.player;
    const before = `${this.run.weapons.join()}|${this.run.slot}`;
    Object.assign(this.run, g.r2);
    if (`${this.run.weapons.join()}|${this.run.slot}` !== before) p.refreshWeapon();
    [p.buffs.rage, p.buffs.haste, p.buffs.shield] = g.b2;
    if (g.i2 > p.invuln + 120 || g.i2 === 0) p.invuln = g.i2;
    p.sinceHit = g.sh;
    if (g.d2 && !p.dead) p.die(false);
    else if (!g.d2 && p.dead) p.revive();
    this.bossTarget = g.boss ? ({ hp: g.boss[0], maxHp: g.boss[1], def: { id: g.boss[2] } } as unknown as Enemy) : null;
    g.rm.split('').forEach((ch, i) => {
      const r = this.dungeon.rooms[i];
      if (!r) return;
      const f = ch.charCodeAt(0) - 48;
      r.discovered = !!(f & 1); r.visited = !!(f & 2); r.cleared = !!(f & 4);
    });
    if (g.ar !== this.lastActive) {
      const old = this.dungeon.rooms[this.lastActive];
      if (old) this.doorTiles(old, false);
      const now = this.dungeon.rooms[g.ar];
      if (now) this.doorTiles(now, true);
      this.lastActive = g.ar;
    }
  }

  private guestEvent(ev: unknown[]) {
    const [type, ...a] = ev as [string, ...never[]];
    const p = this.player;
    const cam = this.cameras.main;
    switch (type) {
      case 'fx': this.fx.replay(a[0], a[1]); break;
      case 'sfx': Audio.sfx(a[0] as SfxName); break;
      case 'mus': Audio.playMusic(a[0] as TrackId | null); break;
      case 'toast': this.hud.toast(a[0], a[1], a[2] || undefined); break;
      case 'tp': p.setPosition(a[0], a[1]); p.vx = p.vy = 0; p.tpSeq = a[2]; break;
      case 'hurt':
        p.vx += a[0]; p.vy += a[1];
        p.flashWhite();
        if (a[2]) { this.fx.shake(0.008, 160); this.events.emit('player-hurt'); }
        break;
      case 'dlg':
        this.remoteLines = a[0];
        this.hud.dialogue.remoteAdvance = () => this.proxyAction('dlgAdv');
        break;
      case 'dlgLine': { const l = this.remoteLines[a[0]]; if (l) this.hud.dialogue.showRemote(l); break; }
      case 'dlgEnd': this.hud.dialogue.hide(); this.hud.dialogue.remoteAdvance = null; break;
      case 'boss': this.hud.showBossBar(a[0]); break;
      case 'bossHide': this.hud.hideBossBar(); break;
      case 'cam':
        if (a[0] === 'pan') { cam.stopFollow(); cam.pan(a[1], a[2], a[3], 'Sine.easeInOut'); }
        else if (a[0] === 'follow') cam.startFollow(p, true, 0.14, 0.14);
        else if (a[0] === 'stop') cam.stopFollow();
        else if (a[0] === 'zoom') cam.zoomTo(a[1], a[2], 'Sine.easeInOut');
        else if (a[0] === 'fade') cam.fadeOut(a[1], a[2], a[3], a[4]);
        break;
      case 'portal':
        this.tweens.add({ targets: p, scale: 0, angle: 360, alpha: 0, duration: 700 });
        p.weaponSprite.setVisible(false);
        break;
    }
  }

  /** Guest: open/close a room's doors without sound (the host sends the sound). */
  private doorTiles(room: Room, closed: boolean) {
    for (const dd of room.doors) {
      this.layer.putTileAt(closed ? T.DOOR : T.CORRIDOR, dd.x, dd.y);
      if (closed) this.fx.puff(dd.x * TILE + 8, dd.y * TILE + 8, 2, 0xa0a0a0);
    }
  }

  private guestUpdate(time: number, dt: number) {
    const p = this.player;
    p.update(time, dt);
    this.world?.update();
    this.sendTimer -= dt;
    if (this.sendTimer <= 0) {
      this.sendTimer = SEND_MS;
      const st: RemoteState = {
        x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, vx: Math.round(p.vx), vy: Math.round(p.vy),
        aim: Math.round(p.aim * 1000) / 1000, dash: p.dashTime > 0, reading: p.reading, seq: p.tpSeq,
      };
      Net.send('p2', st);
    }
    this.currentRoom = this.roomAt(p.x, p.y);
    if (!p.dead) this.guestInteract();
    else { this.prompt.setVisible(false); this.hud.setInteractAvailable(false); }
  }

  /** Guest: notes are read locally; everything else is asked of the host. */
  private guestInteract() {
    const p = this.player;
    const locked = this.cutscene || p.reading || this.inputBlocked;
    let note: Interactable | null = null;
    let bd = 22;
    for (const it of this.interactables) {
      const d = dist(p.x, p.y, it.x, it.y);
      if (it.enabled && d < bd) { bd = d; note = it; }
    }
    const pr = this.net?.pr;
    const key = Input.usingTouch ? '' : '[E] ';
    if (note && !locked) {
      setTextAuto(this.prompt, `${key}${note.label}`, 8).setColor(TEXT_COLORS.white).setPosition(note.x, note.y - 10).setVisible(true);
      if (Input.interact) note.onInteract(p);
    } else if (pr && !locked) {
      setTextAuto(this.prompt, `${key}${pr[0]}`, 8).setColor(String(pr[1])).setPosition(Number(pr[2]), Number(pr[3]) - 10).setVisible(true);
      if (Input.interact) this.proxyAction('use');
    } else this.prompt.setVisible(false);
    this.hud.setInteractAvailable(!locked && (!!note || !!pr));
  }

  // =====================================================================
  // SETUP
  // =====================================================================
  private setupInput() {
    const kb = this.input.keyboard!;
    this.keys = kb.addKeys('W,A,S,D,UP,DOWN,LEFT,RIGHT,SPACE,E,Q,ESC,P,ONE,TWO,SHIFT') as Record<string, Phaser.Input.Keyboard.Key>;
    kb.on('keydown-SPACE', () => (Input.dash = true));
    kb.on('keydown-SHIFT', () => (Input.dash = true));
    kb.on('keydown-E', () => (Input.interact = true));
    kb.on('keydown-Q', () => (Input.swap = true));
    kb.on('keydown-ONE', () => { if (this.run.slot !== 0) Input.swap = true; });
    kb.on('keydown-TWO', () => { if (this.run.slot !== 1 && this.run.weapons[1]) Input.swap = true; });
    kb.on('keydown-ESC', () => this.pauseGame());
    kb.on('keydown-P', () => this.pauseGame());
    kb.on('keydown-K', () => this.cheatKillAll());
    this.input.mouse?.disableContextMenu();
    this.input.on('wheel', () => (Input.swap = true));
    this.input.on('pointermove', (p: Phaser.Input.Pointer) => { if (!p.wasTouch) Input.usingTouch = false; });
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      Audio.unlock();
      if (p.wasTouch) Input.usingTouch = true;
      else if (p.rightButtonDown()) Input.dash = true;
    });
    this.game.events.on('blur', this.onBlur, this);
    this.events.once('shutdown', () => this.game.events.off('blur', this.onBlur, this));
  }

  // in co-op the world can't stop for one player, so switching tabs doesn't pause
  private onBlur() { if (!this.coop && !this.player?.dead && !this.ending) this.pauseGame(); }

  pauseGame() {
    if (this.ending || !this.scene.isActive()) return;
    if (this.coop) {
      // the partner keeps playing: just open the menu over a running world
      if (this.scene.isActive('Pause')) return;
      Input.reset();
      this.inputBlocked = true;
      this.scene.launch('Pause');
      return;
    }
    if (this.player.dead) return;
    Input.reset();
    this.scene.pause();
    this.scene.launch('Pause');
    Audio.setDuck(0.35);
  }

  private decorate() {
    const d = this.dungeon;
    const props = this.stage.props;
    for (const r of d.rooms) {
      // torches/banners on the top wall
      for (let x = r.x0 + 1; x <= r.x1 - 1; x += 4) {
        if (d.tiles[r.y0 - 1]?.[x] !== T.WALL_FACE) continue;
        const wx = x * TILE + 8, wy = (r.y0 - 1) * TILE + 8;
        if (this.stageIndex === 2 && (x - r.x0) % 8 === 5) {
          this.add.image(wx, wy + 2, 'banner').setDepth(DEPTH.DECOR);
          continue;
        }
        const torch = this.add.sprite(wx, wy, 'torch0').setDepth(DEPTH.DECOR).play('torch');
        torch.anims.setProgress(Math.random());
        const glow = this.add.image(wx, wy + 2, 'glow').setDepth(DEPTH.DECOR).setTint(0xff9040).setBlendMode(Phaser.BlendModes.ADD).setAlpha(0.35).setScale(1.2);
        this.tweens.add({ targets: glow, alpha: 0.22, scale: 1.1, duration: 180 + Math.random() * 200, yoyo: true, repeat: -1 });
      }
      // floor props, avoiding doors and center
      const count = r.type === 'boss' ? 4 : this.rng.int(2, 5);
      for (let i = 0; i < count; i++) {
        const x = this.rng.int(r.x0, r.x1), y = this.rng.int(r.y0, r.y1);
        const t = d.tiles[y][x];
        if (t < T.FLOOR || t > T.FLOOR_DECO + 2) continue;
        if (Math.abs(x - r.cx) < 3 && Math.abs(y - r.cy) < 3) continue;
        if (r.doors.some((dd) => Math.abs(dd.x - x) < 3 && Math.abs(dd.y - y) < 3)) continue;
        this.add.image(x * TILE + 8, y * TILE + 8, this.rng.pick(props)).setDepth(DEPTH.DECOR);
      }
    }
    this.demonicDecor();

    // story notes
    const notes = NOTES[this.stageIndex];
    const sr = d.start;
    this.addNote(sr.x0 + 2, sr.y0 + 1, notes[0]);
    const tr = d.rooms.find((r) => r.type === 'treasure')!;
    this.addNote(tr.x0 + 1, tr.y1 - 1, notes[1]);
    const combats = d.rooms.filter((r) => r.type === 'combat');
    const cr = combats[Math.floor(combats.length / 2)];
    this.addNote(cr.x1 - 1, cr.y0, notes[2]);

    // tutorial text in the first stage
    if (this.stageIndex === 0) {
      const touch = Input.usingTouch || isTouchDevice();
      const lines = touch
        ? 'แตะจอฝั่งซ้ายเพื่อเดิน\nปุ่มขวา: โจมตี / แดช / สลับอาวุธ\nเล็งศัตรูที่ใกล้ที่สุดให้อัตโนมัติ'
        : 'WASD: เดิน   เมาส์: เล็ง\nคลิก: โจมตี   SPACE: แดช (หลบ)\nQ: สลับอาวุธ   E: ใช้ / เปิด / อ่าน';
      const extra = this.coop ? '\nล้มแล้วให้คู่หูไปยืนข้าง ๆ เพื่อชุบชีวิต' : '';
      this.add.text(sr.cx * TILE + 8, (sr.y1) * TILE, lines + extra, { ...fontStyle(lines, 8), color: '#ffffff', align: 'center', lineSpacing: 2 })
        .setOrigin(0.5, 1).setScale(0.5).setAlpha(0.55).setDepth(DEPTH.DECOR);
    }

    // treasure chest (the host's world: the guest sees it replicated)
    const owned = this.runs.flatMap((r) => r.weapons);
    let pool = CHEST_POOL[this.stageIndex].filter((w) => !owned.includes(w));
    if (this.stageIndex === 2 && !this.runs[0].weapons.includes('legend')) pool = ['legend'];
    const wid: WeaponId = pool.length ? this.rng.pick(pool) : this.rng.pick(CHEST_POOL[this.stageIndex]);
    if (!this.isGuest) this.dynamic(() => this.addChest(tr.cx * TILE + 8, tr.cy * TILE + 8, wid));

    // throne room setup
    if (this.stage.boss === 'queen') {
      const b = d.boss;
      this.add.image(b.cx * TILE + 8, (b.y0 + 1) * TILE + 4, 'throne').setDepth(DEPTH.DECOR).setScale(1.5);
      for (const dx of [-6, 6]) for (const dy of [3, 9]) {
        const c = this.add.image((b.cx + dx) * TILE + 8, (b.y0 + dy) * TILE + 8, 'candelabra').setDepth(DEPTH.DECOR);
        const g = this.add.image(c.x, c.y - 3, 'glow').setTint(0xffa040).setBlendMode(Phaser.BlendModes.ADD).setAlpha(0.35).setDepth(DEPTH.DECOR);
        this.tweens.add({ targets: g, alpha: 0.2, duration: 250, yoyo: true, repeat: -1 });
      }
      if (!this.isGuest) {
        this.dynamic(() => {
          this.queen = new DemonQueen(this, b.cx * TILE + 8, (b.y0 + 3) * TILE + 8, b);
          this.addEnemy(this.queen);
        });
      }
    }
  }

  /** Scenery outside the playable map: a parallax backdrop plus props scattered in the void. */
  private buildVoid() {
    const d = this.dungeon;
    const st = this.stageIndex;
    const W = d.w * TILE, H = d.h * TILE;
    this.voidLayers = [];
    const back = this.add.tileSprite(0, 0, W, H, `abyss_${st}`).setOrigin(0).setDepth(DEPTH.FLOOR - 3).setTint(0x9a9aa8);
    this.voidLayers.push({ layer: back, k: 0.35 });
    if (st === 2) {
      const lava = this.add.tileSprite(0, 0, W, H, 'abyss_2_glow').setOrigin(0).setDepth(DEPTH.FLOOR - 2.9)
        .setBlendMode(Phaser.BlendModes.ADD).setAlpha(0.55);
      this.voidLayers.push({ layer: lava, k: 0.35 });
      this.tweens.add({ targets: lava, alpha: 0.2, duration: 1800, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
    }
    // drifting mist over the void (a second, slower layer)
    const mist = this.add.tileSprite(0, 0, W, H, 'abyss_1').setOrigin(0).setDepth(DEPTH.FLOOR - 2.5)
      .setTint(st === 0 ? 0x30ff60 : st === 1 ? 0x8090c0 : 0xff3040).setAlpha(0.07).setBlendMode(Phaser.BlendModes.ADD).setTileScale(3);
    this.voidLayers.push({ layer: mist, k: 0.15, drift: 6 });

    // props in deep void (never next to walls)
    const deepVoid = (x: number, y: number) => {
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) if ((d.tiles[y + dy]?.[x + dx] ?? T.VOID) !== T.VOID) return false;
      return true;
    };
    let placed = 0;
    for (let i = 0; i < 900 && placed < Math.floor((d.w * d.h) / 140); i++) {
      const tx = this.rng.int(0, d.w - 1), ty = this.rng.int(0, d.h - 1);
      if (!deepVoid(tx, ty)) continue;
      placed++;
      const x = tx * TILE + this.rng.int(0, 15), y = ty * TILE + this.rng.int(0, 15);
      const depth = DEPTH.FLOOR - 2;
      if (st === 0) {
        // dark trees and the odd glowing mushroom
        if (this.rng.chance(0.75)) this.add.image(x, y, 'bush').setScale(this.rng.int(2, 3)).setTint(0x2a4a2c).setDepth(depth);
        else {
          this.add.image(x, y, 'mushrooms').setTint(0x60a0ff).setDepth(depth);
          const g = this.add.image(x, y, 'glow').setTint(0x40a0ff).setBlendMode(Phaser.BlendModes.ADD).setScale(0.6).setAlpha(0.4).setDepth(depth);
          this.tweens.add({ targets: g, alpha: 0.15, duration: 1400 + this.rng.int(0, 800), yoyo: true, repeat: -1 });
        }
      } else if (st === 1) {
        // forgotten graves, dead trees and lonely candles
        const roll = this.rng.next();
        if (roll < 0.5) this.add.image(x, y, 'grave').setTint(0x50506a).setDepth(depth);
        else if (roll < 0.8) this.add.image(x, y, 'deadtree').setScale(2).setTint(0x30304a).setDepth(depth);
        else {
          this.add.image(x, y, 'candle').setDepth(depth);
          const g = this.add.image(x, y - 3, 'glow').setTint(0xffa040).setBlendMode(Phaser.BlendModes.ADD).setScale(0.5).setAlpha(0.4).setDepth(depth);
          this.tweens.add({ targets: g, alpha: 0.2, duration: 200 + this.rng.int(0, 200), yoyo: true, repeat: -1 });
        }
      } else {
        // rocks floating over the lava, some with skulls or chains
        const rock = this.add.image(x, y, 'floatrock').setScale(this.rng.int(1, 2)).setDepth(depth);
        const extras: Phaser.GameObjects.Image[] = [rock];
        if (this.rng.chance(0.3)) extras.push(this.add.image(x, y - 6, 'skull').setDepth(depth).setTint(0xb0a090));
        else if (this.rng.chance(0.3)) {
          const s = this.add.image(x, y, 'sigil').setScale(0.35).setTint(0xff2040).setBlendMode(Phaser.BlendModes.ADD).setAlpha(0.5).setDepth(depth);
          this.tweens.add({ targets: s, angle: 360, duration: 9000, repeat: -1 });
          extras.push(s);
        }
        this.tweens.add({ targets: extras, y: '-=3', duration: 1600 + this.rng.int(0, 1200), yoyo: true, repeat: -1, ease: 'Sine.easeInOut', delay: this.rng.int(0, 1000) });
      }
    }
  }

  /** Glowing demonic sigils, blood stains, chains and skulls (stronger in later stages). */
  private demonicDecor() {
    const d = this.dungeon;
    const st = this.stageIndex;
    const floorOk = (x: number, y: number) => {
      const t = d.tiles[y]?.[x];
      return t !== undefined && t >= T.FLOOR && t <= T.FLOOR_DECO + 2;
    };
    const sigil = (x: number, y: number, scale: number, alpha: number, color: number) => {
      const s = this.add.image(x, y, 'sigil').setDepth(DEPTH.FLOOR + 0.6).setTint(color).setScale(scale)
        .setAlpha(alpha).setBlendMode(Phaser.BlendModes.ADD);
      this.tweens.add({ targets: s, angle: 360, duration: 40000 / scale, repeat: -1 });
      this.tweens.add({ targets: s, alpha: alpha * 0.45, duration: 1600, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
      const glow = this.add.image(x, y, 'glow').setDepth(DEPTH.FLOOR + 0.55).setTint(color).setScale(scale * 1.6)
        .setAlpha(alpha * 0.5).setBlendMode(Phaser.BlendModes.ADD);
      this.tweens.add({ targets: glow, alpha: alpha * 0.2, duration: 1600, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
    };
    for (const r of d.rooms) {
      const cx = r.cx * TILE + 8, cy = r.cy * TILE + 8;
      // sigils: every combat/boss room from stage 2, some rooms in the forest
      if (r.type === 'boss' && this.stage.boss === 'queen') sigil(cx, cy + 16, 2.6, 0.28, 0xff1840);
      else if (r.type === 'boss') sigil(cx, cy, 1.8, 0.4, st === 0 ? 0x60ff60 : 0x40ffd0);
      else if (r.type === 'combat' && (st > 0 || this.rng.chance(0.4))) sigil(cx, cy, st === 2 ? 1.3 : 1.1, st === 0 ? 0.22 : 0.32, st === 0 ? 0xa040ff : 0xff2040);
      // blood stains on the floor
      const stains = st === 0 ? 0 : st === 1 ? 3 : 5;
      for (let i = 0; i < stains; i++) {
        const x = this.rng.int(r.x0, r.x1), y = this.rng.int(r.y0, r.y1);
        if (!floorOk(x, y)) continue;
        this.add.image(x * TILE + 8, y * TILE + 8, `blood${this.rng.int(0, 2)}`).setDepth(DEPTH.FLOOR + 0.7)
          .setAlpha(0.7).setFlipX(this.rng.chance(0.5)).setAngle(this.rng.int(0, 3) * 90);
      }
      // chains and skulls on the top wall
      if (st > 0) {
        for (let x = r.x0 + 3; x <= r.x1 - 1; x += 4) {
          if (d.tiles[r.y0 - 1]?.[x] !== T.WALL_FACE) continue;
          const wx = x * TILE + 8, wy = (r.y0 - 1) * TILE + 2;
          if (this.rng.chance(0.5)) {
            const ch = this.add.image(wx, wy, 'chain').setOrigin(0.5, 0).setDepth(DEPTH.DECOR);
            this.tweens.add({ targets: ch, angle: { from: -4, to: 4 }, duration: 1800 + this.rng.int(0, 800), yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
          } else {
            this.add.image(wx, wy + 8, 'skull').setDepth(DEPTH.DECOR).setTint(0xd8d0c0);
            const eyes = this.add.image(wx, wy + 8, 'glow').setDepth(DEPTH.DECOR).setTint(0xff2040).setScale(0.14).setBlendMode(Phaser.BlendModes.ADD).setAlpha(0.5);
            this.tweens.add({ targets: eyes, alpha: 0.15, duration: 900 + this.rng.int(0, 600), yoyo: true, repeat: -1 });
          }
        }
      }
    }
  }

  private setupAmbient() {
    const kind = this.stage.ambient;
    const cfg: Phaser.Types.GameObjects.Particles.ParticleEmitterConfig =
      kind === 'fireflies'
        ? { speedX: { min: -8, max: 8 }, speedY: { min: -10, max: 4 }, lifespan: 3000, scale: { start: 1, end: 0.2 }, alpha: { start: 0, end: 0.9, ease: 'Sine.easeInOut' } as never, tint: [0xd0ff60, 0xffe080], frequency: 220, blendMode: 'ADD' }
        : kind === 'fog'
          ? { speedX: { min: 4, max: 14 }, speedY: { min: -2, max: 2 }, lifespan: 5000, scale: { start: 3, end: 5 }, alpha: { start: 0.07, end: 0 }, tint: 0xa0a8c0, frequency: 260 }
          : { speedX: { min: -6, max: 6 }, speedY: { min: -30, max: -10 }, lifespan: 2600, scale: { start: 1, end: 0 }, alpha: { start: 0.9, end: 0 }, tint: [0xff6020, 0xffa040, 0xff2040], frequency: 140, blendMode: 'ADD' };
    const tex = kind === 'fog' ? 'smoke' : kind === 'fireflies' ? 'firefly' : 'px';
    this.ambient = this.add.particles(0, 0, tex, {
      ...cfg,
      emitZone: { type: 'random', source: new Phaser.Geom.Rectangle(-180, -100, 360, 200) } as Phaser.Types.GameObjects.Particles.EmitZoneData,
    }).setDepth(DEPTH.FX - 2);
  }

  // =====================================================================
  // INTERACTABLES & PICKUPS
  // =====================================================================
  private addNote(tx: number, ty: number, msg: string) {
    const s = this.add.image(tx * TILE + 8, ty * TILE + 8, 'note').setDepth(DEPTH.DECOR + 1);
    this.tweens.add({ targets: s, y: s.y - 1, duration: 800, yoyo: true, repeat: -1 });
    const it: Interactable = {
      x: s.x, y: s.y, label: 'อ่าน', sprite: s, enabled: true, note: true,
      onInteract: async (p) => {
        const lines: Line[] = [{ who: 'sign', text: msg }];
        if (!this.coop) {
          this.cutscene = true;
          await this.hud.dialogue.play(lines);
          this.cutscene = false;
          return;
        }
        // co-op: only the reader stops (and can't be hurt while reading)
        p.reading = true;
        await this.hud.dialogue.play(lines);
        p.reading = false;
      },
    };
    this.interactables.push(it);
  }

  private addChest(x: number, y: number, weapon: WeaponId) {
    const s = this.add.image(x, y, 'chest').setDepth(DEPTH.ENTITY - 1);
    const it: Interactable = {
      x, y, label: 'เปิด', sprite: s, enabled: true,
      onInteract: () => {
        it.enabled = false;
        s.setTexture('chest_open');
        Audio.sfx('chest');
        this.fx.burst(x, y - 4, 0xf0c040, 20);
        this.fx.ringPulse(x, y, 0xf0c040, 1);
        this.addWeaponDrop(x, y + 14, weapon);
      },
    };
    this.interactables.push(it);
  }

  addWeaponDrop(x: number, y: number, weapon: WeaponId) {
    const def = WEAPONS[weapon];
    const s = this.add.image(x, y, def.texture).setDepth(DEPTH.PICKUP).setOrigin(0.5);
    const glow = this.add.image(x, y, 'glow').setDepth(DEPTH.PICKUP - 1).setBlendMode(Phaser.BlendModes.ADD)
      .setTint(Phaser.Display.Color.HexStringToColor(RARITY_COLOR[def.rarity]).color).setScale(0.5).setAlpha(0.6);
    this.tweens.add({ targets: [s], y: y - 3, duration: 700, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
    const it: Interactable = {
      x, y, label: def.name, labelColor: RARITY_COLOR[def.rarity], sprite: s, extra: [glow], enabled: true,
      onInteract: (p) => {
        const r = p.run;
        const emptySlot = r.weapons.findIndex((w) => !w);
        let dropped: WeaponId | null = null;
        if (emptySlot >= 0) { r.weapons[emptySlot] = weapon; r.slot = emptySlot; }
        else { dropped = r.weapons[r.slot]; r.weapons[r.slot] = weapon; }
        this.removeInteractable(it);
        p.refreshWeapon();
        Audio.sfx('pickup');
        this.toast(p, `${def.name}!`, RARITY_COLOR[def.rarity], def.desc);
        this.events.emit('weapon-changed');
        if (dropped) this.addWeaponDrop(p.x, p.y + 8, dropped);
      },
    };
    this.interactables.push(it);
  }

  private removeInteractable(it: Interactable) {
    it.enabled = false;
    it.sprite.destroy();
    it.extra?.forEach((e) => e.destroy());
    this.interactables = this.interactables.filter((i) => i !== it);
  }

  private addPortal(x: number, y: number) {
    const s = this.add.image(x, y, 'portal').setDepth(DEPTH.DECOR + 1).setScale(0);
    const glow = this.add.image(x, y, 'glow').setDepth(DEPTH.DECOR).setTint(0xa060ff).setBlendMode(Phaser.BlendModes.ADD).setScale(1.5).setAlpha(0.6);
    this.tweens.add({ targets: s, scale: 1, duration: 600, ease: 'Back.easeOut' });
    this.tweens.add({ targets: s, angle: 360, duration: 3000, repeat: -1 });
    Audio.sfx('portal');
    const it: Interactable = {
      x, y, label: this.coop ? 'ไปด่านต่อไป (ทั้งคู่)' : 'ไปด่านต่อไป', labelColor: TEXT_COLORS.purple, sprite: s, extra: [glow], enabled: true,
      onInteract: () => {
        it.enabled = false;
        this.goNextStage();
      },
    };
    this.interactables.push(it);
  }

  spawnPickup(x: number, y: number, kind: Pickup['kind']) {
    const tex = kind === 'heart' ? 'heart' : `buff_${kind}`;
    const s = this.add.image(x, y, tex).setDepth(DEPTH.PICKUP);
    const glowTint = kind === 'heart' ? 0xff4060 : kind === 'rage' ? 0xff4040 : kind === 'haste' ? 0x40c0ff : 0xf0c040;
    const glow = this.add.image(x, y, 'glow').setDepth(DEPTH.PICKUP - 0.5).setBlendMode(Phaser.BlendModes.ADD).setTint(glowTint).setScale(0.45).setAlpha(0.5);
    const shadow = this.add.image(x, y + 6, 'shadow').setDepth(DEPTH.SHADOW).setScale(0.7);
    // little pop out
    const a = Math.random() * Math.PI * 2;
    this.tweens.add({ targets: s, x: x + Math.cos(a) * 10, y: y + Math.sin(a) * 10, duration: 250, ease: 'Quad.easeOut' });
    this.pickups.push({ sprite: s, kind, t: 0, glow, shadow });
  }

  private updatePickups(dt: number) {
    for (const pk of [...this.pickups]) {
      pk.t += dt;
      const bob = Math.sin(pk.t / 220) * 1.5;
      pk.sprite.setScale(1 + Math.sin(pk.t / 200) * 0.08);
      pk.sprite.setDisplayOrigin(pk.sprite.width / 2, pk.sprite.height / 2 - bob);
      pk.glow.setPosition(pk.sprite.x, pk.sprite.y - bob).setAlpha(0.4 + Math.sin(pk.t / 180) * 0.15);
      pk.shadow.setPosition(pk.sprite.x, pk.sprite.y + 6).setScale(0.7 - bob * 0.04, 0.7);
      if (pk.t < 400) continue;
      // the nearest hero who wants it (hearts only go to the hurt)
      let p: Player | null = null;
      let d = 44;
      for (const o of this.players) {
        if (!o.alive || (pk.kind === 'heart' && o.run.hp >= o.run.maxHp)) continue;
        const od = dist(o.x, o.y, pk.sprite.x, pk.sprite.y);
        if (od < d) { d = od; p = o; }
      }
      if (!p) continue;
      const a = Math.atan2(p.y - pk.sprite.y, p.x - pk.sprite.x);
      const sp = (dt / 1000) * (60 + (44 - d) * 6);
      pk.sprite.x += Math.cos(a) * sp; pk.sprite.y += Math.sin(a) * sp;
      if (d < 10) {
        if (pk.kind === 'heart') { p.heal(2); Audio.sfx('heal'); }
        else {
          if (pk.kind === 'shield') p.buffs.shield = 15000;
          else p.buffs[pk.kind] = 10000;
          Audio.sfx('buff');
          const names = { rage: ['คลั่ง!', 'ดาเมจ x1.6'], haste: ['เร่งความเร็ว!', 'เร็วขึ้นทุกอย่าง'], shield: ['โล่!', 'กันการโจมตีได้ 1 ครั้ง'] } as const;
          this.toast(p, names[pk.kind][0], pk.kind === 'rage' ? TEXT_COLORS.red : pk.kind === 'haste' ? TEXT_COLORS.blue : TEXT_COLORS.gold, names[pk.kind][1]);
          this.fx.ringPulse(p.x, p.y, 0xffffff, 0.8);
        }
        pk.sprite.destroy(); pk.glow.destroy(); pk.shadow.destroy();
        this.pickups = this.pickups.filter((x) => x !== pk);
      }
    }
  }

  private bestInteractable(p: Player, skipNotes: boolean) {
    let best: Interactable | null = null;
    let bd = 22;
    for (const it of this.interactables) {
      if (!it.enabled || (skipNotes && it.note)) continue;
      const d = dist(p.x, p.y, it.x, it.y);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }

  private updateInteract() {
    const p = this.player;
    const locked = this.cutscene || p.reading || this.inputBlocked || !p.alive;
    const best = locked ? null : this.bestInteractable(p, false);
    this.hud.setInteractAvailable(!!best);
    if (best) {
      const key = Input.usingTouch ? '' : '[E] ';
      setTextAuto(this.prompt, `${key}${best.label}`, 8).setColor(best.labelColor ?? TEXT_COLORS.white)
        .setPosition(best.x, best.y - 10).setVisible(true);
      if (Input.interact) best.onInteract(p);
    } else this.prompt.setVisible(false);

    // the guest's hero (notes are handled on the guest's screen)
    const p2 = this.players[1];
    if (this.mode === 'host' && p2) {
      const b2 = p2.alive && !this.cutscene && !p2.reading ? this.bestInteractable(p2, true) : null;
      this.p2Prompt = b2;
      if (this.p2Use && b2?.enabled) b2.onInteract(p2);
    }
    this.p2Use = false;
  }

  // =====================================================================
  // CO-OP: DOWN & REVIVE
  // =====================================================================
  private markDown(p: Player) {
    if (this.downMarks.has(p)) return;
    const ring = this.add.image(p.x, p.y, 'ring').setTint(0x7ee07a).setDepth(DEPTH.FX).setScale(0.2).setAlpha(0.8).setBlendMode(Phaser.BlendModes.ADD);
    const heart = this.add.image(p.x, p.y - 16, 'heart').setDepth(DEPTH.TEXT - 2);
    this.tweens.add({ targets: heart, y: p.y - 19, duration: 500, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
    this.downMarks.set(p, { heart, ring, t: 0 });
  }

  private revivePlayer(p: Player, hp: number) {
    const m = this.downMarks.get(p);
    m?.heart.destroy(); m?.ring.destroy();
    this.downMarks.delete(p);
    p.revive(hp);
    this.fx.heartBurst(p.x, p.y - 4, 14);
    this.fx.ringPulse(p.x, p.y, 0x7ee07a, 1.2);
    Audio.sfx('heal');
  }

  private updateRevive(dt: number) {
    for (const [p, m] of this.downMarks) {
      const helper = this.players.find((o) => o !== p && o.alive && dist(o.x, o.y, p.x, p.y) < 24);
      m.t = helper ? m.t + dt : Math.max(0, m.t - dt * 2);
      const k = m.t / REVIVE_MS;
      m.ring.setPosition(p.x, p.y + 2).setScale(0.25 + k * 0.5).setAlpha(helper ? 0.9 : 0.35);
      m.heart.x = p.x;
      if (k >= 1) {
        this.revivePlayer(p, Math.ceil(p.run.maxHp / 2));
        this.toast(null, 'ชุบชีวิตสำเร็จ!', TEXT_COLORS.green, 'รักกันต้องช่วยกัน');
      }
    }
  }

  /** Clearing a room gets fallen heroes back up. */
  private reviveAll() {
    for (const p of [...this.downMarks.keys()]) this.revivePlayer(p, 2);
  }

  // =====================================================================
  // COMBAT HELPERS (used by enemies / weapons)
  // =====================================================================
  liveEnemies(): Enemy[] {
    return (this.enemies.getChildren() as Enemy[]).filter((e) => e.active && !e.dead);
  }

  nearestEnemy(x: number, y: number, range: number): Enemy | null {
    let best: Enemy | null = null;
    let bd = range;
    for (const e of this.liveEnemies()) {
      if (e.state === 'spawn') continue;
      if (e instanceof DemonQueen && !e.engaged) continue;
      const d = dist(x, y, e.x, e.y);
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  /** Auto-aim target for touch controls (the guest only knows enemy positions from the host). */
  aimTarget(x: number, y: number, range: number): { x: number; y: number } | null {
    if (!this.isGuest) return this.nearestEnemy(x, y, range);
    let best: { x: number; y: number } | null = null;
    let bd = range;
    for (const e of this.net?.en ?? []) {
      const d = dist(x, y, e[0], e[1]);
      if (d < bd) { bd = d; best = { x: e[0], y: e[1] }; }
    }
    return best;
  }

  /** The hero an enemy goes after: the nearest one standing (readers are a last resort). */
  targetFor(e: { x: number; y: number }): Player | null {
    let best: Player | null = null;
    let bd = Infinity;
    for (const p of this.players) {
      if (!p.alive) continue;
      const d = dist(e.x, e.y, p.x, p.y) + (p.reading ? 400 : 0);
      if (d < bd) { bd = d; best = p; }
    }
    return best;
  }

  addEnemy(e: Enemy) {
    this.enemies.add(e);
    const b = e.body as Phaser.Physics.Arcade.Body;
    b.setImmovable(!!e.def.boss);
    b.setCollideWorldBounds(true);
  }

  minionCount() { return this.liveEnemies().filter((e) => e.minion).length; }

  enemyShoot(x: number, y: number, angle: number, speed: number, tex: string, dmg: number, opts: BulletOpts = {}) {
    const b = this.eBullets.get() as Bullet | null;
    if (!b) return null;
    b.fire(x, y, angle, speed, tex, dmg, { life: 6000, ...opts });
    return b;
  }

  clearEnemyBullets() {
    this.eBullets.children.each((o) => {
      const b = o as Bullet;
      if (b.active) { this.fx.puff(b.x, b.y, 1, 0xffc0e0); b.kill(); }
      return true;
    });
  }

  private bulletWall(b: Bullet) {
    if (!b.active) return;
    this.fx.burst(b.x, b.y, 0xd0c8b0, 3);
    b.kill();
  }

  private bulletHitEnemy(b: Bullet, e: Enemy) {
    if (!b.active || e.dead || e.state === 'spawn' || b.hits.has(e)) return;
    if (e instanceof DemonQueen && !e.engaged) return;
    b.hits.add(e);
    e.hit(b.damage, Math.atan2(b.body!.velocity.y, b.body!.velocity.x), b.knock, b.crit);
    if (b.pierce > 0) b.pierce--;
    else b.kill();
  }

  private bulletHitPlayer(p: Player, b: Bullet) {
    if (!b.active || p.dead) return;
    if (p.dashTime > 0 || p.invuln > 0 || this.cutscene || p.reading) return;
    p.hurt(b.damage, b.x, b.y);
    this.fx.burst(b.x, b.y, 0xff6080, 6);
    b.kill();
  }

  telegraphLine(x: number, y: number, angle: number, len: number, width: number, ms: number, color = 0xff4040) {
    const r = this.add.rectangle(x, y, len, width, color, 0.18).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.TELEGRAPH);
    const c = this.add.rectangle(x, y, len, 1, color, 0.85).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.TELEGRAPH);
    this.tweens.add({ targets: [r, c], alpha: { from: 0.9, to: 0.3 }, duration: 120, yoyo: true, repeat: Math.max(0, Math.floor(ms / 240) - 1) });
    this.time.delayedCall(ms, () => { r.destroy(); c.destroy(); });
  }

  telegraphCircle(x: number, y: number, r: number, ms: number, dmg: number, color = 0xff4040, meteor = false) {
    const sc = (r * 2) / 64;
    const ring = this.add.image(x, y, 'ring').setTint(color).setScale(sc).setAlpha(0.9).setDepth(DEPTH.TELEGRAPH);
    const fill = this.add.image(x, y, 'circle').setTint(color).setScale(0).setAlpha(0.3).setDepth(DEPTH.TELEGRAPH);
    this.tweens.add({ targets: fill, scale: sc, duration: ms, ease: 'Linear' });
    if (meteor) {
      const m = this.add.image(x - 60, y - 160, 'q_big').setDepth(DEPTH.FX).setScale(1.4).setAlpha(0);
      this.time.delayedCall(Math.max(0, ms - 320), () => {
        m.setAlpha(1);
        this.tweens.add({ targets: m, x, y, duration: 320, ease: 'Quad.easeIn', onComplete: () => m.destroy() });
      });
    }
    this.time.delayedCall(ms, () => {
      ring.destroy(); fill.destroy();
      if (this.ending) return;
      this.fx.burst(x, y, color, 14);
      this.fx.ringPulse(x, y, color, sc * 1.1, 300);
      this.fx.shake(0.004, 100);
      Audio.sfx('explode', 90);
      for (const p of this.players) if (p.alive && dist(x, y, p.x, p.y) < r + 3) p.hurt(dmg, x, y);
    });
  }

  beam(x: number, y: number, angle: number, len: number, width: number, warnMs: number, activeMs: number, dmg: number) {
    const warn = this.add.rectangle(x, y, len, width, 0xff2050, 0.15).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.TELEGRAPH);
    const line = this.add.rectangle(x, y, len, 1, 0xff4070, 0.9).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.TELEGRAPH);
    this.tweens.add({ targets: [warn, line], alpha: { from: 1, to: 0.35 }, duration: 100, yoyo: true, repeat: -1 });
    this.time.delayedCall(warnMs, () => {
      warn.destroy(); line.destroy();
      if (this.ending) return;
      const outer = this.add.rectangle(x, y, len, width, 0xff2060, 0.85).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.FX).setBlendMode(Phaser.BlendModes.ADD);
      const core = this.add.rectangle(x, y, len, width * 0.4, 0xffffff, 1).setOrigin(0, 0.5).setRotation(angle).setDepth(DEPTH.FX);
      this.fx.shake(0.006, activeMs);
      const ev = this.time.addEvent({
        delay: 30, repeat: Math.floor(activeMs / 30), callback: () => {
          for (const p of this.players) if (p.alive && pointToRay(p.x, p.y, x, y, angle, len) < width / 2 + 2) p.hurt(dmg, x, y);
        },
      });
      this.tweens.add({ targets: [outer, core], scaleY: 0, alpha: 0, delay: activeMs * 0.7, duration: activeMs * 0.3, onComplete: () => { outer.destroy(); core.destroy(); ev.remove(); } });
    });
  }

  /** Spawn an enemy with a summoning-circle telegraph. */
  summon(id: EnemyId, x: number, y: number, opts: { elite?: boolean; minion?: boolean; wave?: boolean } = {}) {
    const minion = opts.minion ?? !opts.wave;
    // clamp into the current room
    const r = this.activeRoom ?? this.currentRoom;
    if (r) {
      x = Phaser.Math.Clamp(x, (r.x0 + 1) * TILE, (r.x1) * TILE);
      y = Phaser.Math.Clamp(y, (r.y0 + 1) * TILE, (r.y1) * TILE);
    }
    this.pendingSpawns++;
    const elite = !!opts.elite;
    const circle = this.add.image(x, y, 'summon').setDepth(DEPTH.TELEGRAPH).setTint(elite ? 0xff3050 : 0xc080ff).setScale(0.2).setAlpha(0.9);
    this.tweens.add({ targets: circle, scale: elite ? 1 : 0.7, angle: 180, duration: 650 });
    Audio.sfx('spawn', 80);
    this.time.delayedCall(700, () => {
      circle.destroy();
      this.pendingSpawns--;
      if (this.ending || !this.anyAlive) return;
      if (this.time.now < this.cheatUntil) return; // cancelled by the secret kill-all
      const e = new Enemy(this, x, y, ENEMIES[id], { elite, minion });
      this.addEnemy(e);
      this.fx.puff(x, y, 5, 0xc0a0ff);
    });
  }

  randomPointInRoom(minDist: number) {
    const r = this.activeRoom ?? this.currentRoom;
    if (!r) return null;
    const t = this.dungeon.tiles;
    for (let i = 0; i < 50; i++) {
      const x = this.rng.int(r.x0 + 1, r.x1 - 1), y = this.rng.int(r.y0 + 1, r.y1 - 1);
      const tile = t[y][x];
      if (tile === T.BLOCK || tile === T.BLOCK_FACE) continue;
      if (t[y + 1]?.[x] === T.BLOCK) continue;
      const wx = x * TILE + 8, wy = y * TILE + 8;
      if (this.players.some((p) => p.alive && dist(wx, wy, p.x, p.y) < minDist)) continue;
      return { x: wx, y: wy };
    }
    return { x: r.cx * TILE + 8, y: r.cy * TILE + 8 };
  }

  // =====================================================================
  // ROOMS
  // =====================================================================
  private setDoors(room: Room, closed: boolean) {
    for (const dd of room.doors) {
      this.layer.putTileAt(closed ? T.DOOR : T.CORRIDOR, dd.x, dd.y);
      if (closed) this.fx.puff(dd.x * TILE + 8, dd.y * TILE + 8, 2, 0xa0a0a0);
    }
    Audio.sfx(closed ? 'door' : 'doorOpen');
  }

  private updateRooms() {
    for (const p of this.players) {
      const tx = Math.floor(p.x / TILE), ty = Math.floor(p.y / TILE);
      const room = this.roomAt(p.x, p.y);
      if (room && !room.visited) {
        room.visited = true; room.discovered = true;
        room.links.forEach((id) => (this.dungeon.rooms[id].discovered = true));
      }
      if (p === this.player) this.currentRoom = room;
      if (!p.alive || !room || room.cleared || this.activeRoom) continue;
      const inside = tx >= room.x0 + 1 && tx <= room.x1 - 1 && ty >= room.y0 + 1 && ty <= room.y1 - 1;
      if (!inside) continue;
      if (room.type === 'combat') this.startCombatRoom(room, p);
      else if (room.type === 'boss') this.startBossRoom(room, p);
    }
  }

  private startCombatRoom(room: Room, trigger: Player) {
    this.activeRoom = room;
    this.roomOrder++;
    this.gather(room, trigger);
    this.setDoors(room, true);
    this.wavesLeft = this.rng.int(this.stage.waves[0], this.stage.waves[1]);
    this.waveIndex = 0;
    this.spawnWave();
  }

  private spawnWave() {
    const st = this.stage;
    let budget = st.budget + (this.roomOrder - 1) * st.budgetGrowth + this.waveIndex * 0.6;
    const pool = Object.entries(st.pool) as [EnemyId, number][];
    const total = pool.reduce((a, [, w]) => a + w, 0);
    const picks: EnemyId[] = [];
    let guard = 0;
    while (budget > 0.5 && picks.length < 9 && guard++ < 50) {
      let roll = Math.random() * total;
      let id = pool[0][0];
      for (const [eid, w] of pool) { roll -= w; if (roll <= 0) { id = eid; break; } }
      const cost = ENEMIES[id].cost;
      if (cost > budget + 0.6) continue;
      picks.push(id);
      budget -= cost;
    }
    for (const id of picks) {
      const pt = this.randomPointInRoom(70)!;
      this.summon(id, pt.x, pt.y, { wave: true, minion: false, elite: Math.random() < st.eliteChance });
    }
    this.waveIndex++;
    this.wavesLeft--;
  }

  /** Secret owner-only cheat: instantly defeat every monster (and skip the rest of the room's waves). */
  cheatKillAll() {
    if (!Cheat.enabled || this.isGuest || this.ending || !this.anyAlive || this.cutscene) return;
    this.wavesLeft = 0;
    this.cheatUntil = this.time.now + 900;
    let n = 0;
    for (const e of this.liveEnemies()) {
      if (e instanceof DemonQueen && !e.engaged) continue;
      e.die();
      n++;
    }
    this.time.delayedCall(50, () => this.clearEnemyBullets());
    this.fx.flash(250, 255, 240, 200);
    this.fx.shake(0.01, 250);
    if (n) this.toast(null, 'พลังลับ!', TEXT_COLORS.gold);
  }

  private updateWaves(dt: number) {
    const room = this.activeRoom;
    if (!room || room.type !== 'combat') return;
    // the Queen waits dormant in her throne room for the whole stage: she never counts toward clearing other rooms
    const remaining = this.liveEnemies().filter((e) => e !== this.queen).length;
    if (this.pendingSpawns > 0 || remaining > 0) { this.waveDelay = 500; return; }
    this.waveDelay -= dt;
    if (this.waveDelay > 0) return;
    if (this.wavesLeft > 0) this.spawnWave();
    else this.roomCleared(room);
  }

  private roomCleared(room: Room) {
    room.cleared = true;
    this.activeRoom = null;
    this.setDoors(room, false);
    Audio.sfx('clear');
    this.toast(null, 'เคลียร์ห้องแล้ว!', TEXT_COLORS.green);
    this.reviveAll();
    const lead = this.players.find((p) => p.alive) ?? this.player;
    const cx = lead.x, cy = lead.y;
    if (Math.random() < 0.4) this.spawnPickup(cx, cy - 20, 'heart');
    if (Math.random() < 0.18) this.spawnPickup(cx + 16, cy - 20, this.rng.pick(['rage', 'haste', 'shield'] as const));
    // two heroes: a second heart now and then
    if (this.players.length > 1 && Math.random() < 0.3) this.spawnPickup(cx - 16, cy - 20, 'heart');
  }

  private async startBossRoom(room: Room, trigger: Player) {
    if (this.mode === 'host') Coop.bossCheckpoint(this.runs);
    else Progress.bossCheckpoint(this.run);
    this.activeRoom = room;
    this.gather(room, trigger);
    this.setDoors(room, true);
    this.cutscene = true;
    for (const p of this.players) { p.setVelocity(0, 0); p.vx = p.vy = 0; }
    const bx = room.cx * TILE + 8, by = (room.cy - 2) * TILE + 8;
    this.camStop();

    if (this.stage.boss === 'queen' && this.queen) {
      Audio.playMusic('tense');
      this.camPan(this.queen.x, this.queen.y + 30, 1200);
      await wait(this, 1300);
      await this.story(QUEEN_PREFIGHT);
      this.camPan(this.player.x, this.player.y, 600);
      await wait(this, 650);
      this.camFollow();
      this.cutscene = false;
      this.bossTarget = this.queen;
      this.queen.activate();
      Audio.playMusic('boss');
      this.showBoss(this.queen.def.name);
      return;
    }

    const id = this.stage.boss as EnemyId;
    this.camPan(bx, by, 900);
    await wait(this, 500);
    const boss = new Enemy(this, bx, by, ENEMIES[id]);
    this.addEnemy(boss);
    if (id === 'slimeking') {
      const crown = this.add.image(bx, by, 'crown').setDepth(DEPTH.ENTITY + 1).setScale(2);
      this.events.on('update', () => {
        if (!boss.active) { crown.destroy(); return; }
        crown.setPosition(boss.x, boss.y - boss.displayHeight * 0.42).setScale(boss.scaleX / 1.5);
      });
    }
    Audio.sfx('roar');
    this.fx.shake(0.01, 400);
    await wait(this, 700);
    await this.story(BOSS_INTRO[id]);
    this.camPan(this.player.x, this.player.y, 500);
    await wait(this, 550);
    this.camFollow();
    this.cutscene = false;
    this.bossTarget = boss;
    Audio.playMusic('boss');
    this.showBoss(boss.def.name);
  }

  async queenPhaseDialogue(phase: number) {
    this.cutscene = true;
    await wait(this, 500);
    await this.story(phase === 1 ? QUEEN_PHASE2 : QUEEN_PHASE3);
    this.cutscene = false;
    // a little mercy between phases
    const r = this.dungeon.boss;
    this.spawnPickup((r.x0 + 3) * TILE, (r.y1 - 2) * TILE, 'heart');
    this.spawnPickup((r.x1 - 2) * TILE, (r.y1 - 2) * TILE, phase === 2 ? 'shield' : 'heart');
    if (this.players.length > 1) this.reviveAll();
  }

  // =====================================================================
  // EVENTS
  // =====================================================================
  onEnemyKilled(e: Enemy) {
    this.runs[0].kills++;
    for (const p of this.players) if (p.alive && Math.random() < p.run.lifesteal) p.heal(1);
    if (e.def.boss && e.def.id !== 'queen') {
      this.bossTarget = null;
      this.hideBoss();
      this.fx.shake(0.015, 600);
      this.fx.flash(300);
      for (const m of this.liveEnemies()) if (m !== this.queen) m.die();
      this.clearEnemyBullets();
      const room = this.activeRoom!;
      this.time.delayedCall(900, () => {
        room.cleared = true;
        this.activeRoom = null;
        this.setDoors(room, false);
        Audio.playMusic(this.stage.music);
        Audio.sfx('clear');
        this.toast(null, 'ปราบบอสสำเร็จ!', TEXT_COLORS.gold);
        this.reviveAll();
        const owned = this.runs.flatMap((r) => r.weapons);
        const pool = CHEST_POOL[this.stageIndex].filter((w) => !owned.includes(w));
        this.addChest(room.cx * TILE - 24, room.cy * TILE + 8, pool.length ? this.rng.pick(pool) : 'crossbow');
        // co-op: a chest for each hero
        if (this.players.length > 1) this.addChest(room.cx * TILE - 24, room.cy * TILE + 40, this.rng.pick(CHEST_POOL[this.stageIndex]));
        this.spawnPickup(room.cx * TILE + 40, room.cy * TILE + 8, 'heart');
        this.spawnPickup(room.cx * TILE + 40, room.cy * TILE + 8, 'heart');
        this.addPortal(room.cx * TILE + 8, (room.cy - 3) * TILE + 8);
      });
      return;
    }
    if (e.minion) return;
    const heartChance = e.elite ? 0.5 : 0.08;
    if (Math.random() < heartChance) this.spawnPickup(e.x, e.y, 'heart');
    else if (Math.random() < (e.elite ? 0.35 : 0.03)) this.spawnPickup(e.x, e.y, this.rng.pick(['rage', 'haste', 'shield'] as const));
  }

  onPlayerDeath(p: Player) {
    if (this.players.length > 1 && this.anyAlive) {
      // co-op: down, not out
      this.markDown(p);
      const other = this.players.find((o) => o !== p)!;
      this.toast(p, 'คุณล้มแล้ว!', TEXT_COLORS.red, 'รอคู่หูมายืนข้าง ๆ เพื่อชุบชีวิต');
      this.toast(other, 'คู่หูล้มแล้ว!', TEXT_COLORS.pink, 'ไปยืนข้าง ๆ เพื่อชุบชีวิต (หรือเคลียร์ห้อง)');
      return;
    }
    for (const r of this.runs) r.deaths++;
    Progress.data.totalDeaths++;
    Progress.save();
    this.camStop();
    this.cameras.main.zoomTo(WORLD_ZOOM * 1.4, 1200, 'Sine.easeInOut');
    this.send('cam', 'zoom', WORLD_ZOOM * 1.4, 1200);
    Audio.playMusic(null);
    Audio.sfx('gameover');
    const atBoss = this.activeRoom?.type === 'boss';
    this.time.delayedCall(1800, () => {
      if (this.mode === 'host') { Coop.gameOver(this.runs, atBoss); return; }
      this.scene.stop('HUD');
      this.scene.start('GameOver', { run: this.run, atBoss });
    });
  }

  async onQueenDefeated(q: DemonQueen) {
    if (this.ending) return;
    this.ending = true;
    this.cutscene = true;
    this.bossTarget = null;
    this.hideBoss();
    this.clearEnemyBullets();
    for (const m of this.liveEnemies()) if (m !== q) m.die();
    Audio.playMusic(null);
    Audio.sfx('explode');
    this.fx.flash(600, 255, 220, 240);
    this.fx.shake(0.02, 900);
    this.camStop();
    this.camPan(q.x, q.y + 10, 1200);
    this.cameras.main.zoomTo(WORLD_ZOOM * 1.3, 1600, 'Sine.easeInOut');
    this.send('cam', 'zoom', WORLD_ZOOM * 1.3, 1600);
    this.tweens.add({ targets: q, scaleY: q.baseScale * 0.85, duration: 600, delay: 500 });
    q.setTexture('queen_cry');
    Progress.data.clears++;
    Progress.save();
    await wait(this, 2200);
    this.cameras.main.fadeOut(1200, 0, 0, 0);
    this.send('cam', 'fade', 1200, 0, 0, 0);
    await wait(this, 1300);
    if (this.mode === 'host') { Coop.ending(this.runs, this.players.map((p) => p.weapon.id)); return; }
    this.scene.stop('HUD');
    this.scene.start('Ending', { run: this.run, weapon: this.player.weapon.id });
  }

  private goNextStage() {
    this.cutscene = true;
    Audio.sfx('portal');
    for (const p of this.players) {
      if (p.kind === 'remote') continue; // the guest animates its own hero
      this.tweens.add({ targets: p, scale: 0, angle: 360, alpha: 0, duration: 700 });
      p.weaponSprite.setVisible(false);
    }
    this.send('portal');
    this.cameras.main.fadeOut(800, 20, 0, 40);
    this.send('cam', 'fade', 800, 20, 0, 40);
    this.time.delayedCall(850, () => {
      this.flushSnapshot();
      if (this.mode === 'host') {
        Coop.perk2 = null;
        Net.send('upg');
      }
      this.scene.pause();
      this.scene.launch('Upgrade', { run: this.runs[0], run2: this.runs[1] });
    });
  }

  /** Called by UpgradeScene after a perk is chosen. */
  continueToNextStage() {
    this.run.stage++;
    this.run.armor = this.run.maxArmor;
    this.scene.stop('HUD');
    this.scene.start('Game', { run: this.run });
  }

  // =====================================================================
  // UPDATE
  // =====================================================================
  private flushSnapshot() {
    if (this.mode !== 'host' || !this.mirror || !this.guestReady || !this.players[1]) return;
    Net.send('snap', this.mirror.snapshot(this.seed, this.netState()));
  }

  update(time: number, dt: number) {
    if (dt > 100) dt = 100;
    // keyboard movement
    const k = this.keys;
    Input.moveX = (k.D.isDown || k.RIGHT.isDown ? 1 : 0) - (k.A.isDown || k.LEFT.isDown ? 1 : 0);
    Input.moveY = (k.S.isDown || k.DOWN.isDown ? 1 : 0) - (k.W.isDown || k.UP.isDown ? 1 : 0);
    Input.attack = !Input.usingTouch && this.input.activePointer.leftButtonDown() && !this.hud?.pointerOverUI;
    if (this.coop) this.inputBlocked = this.scene.isActive('Pause');

    if (this.isGuest) this.guestUpdate(time, dt);
    else {
      if (!this.cutscene && this.anyAlive) this.runs[0].timeMs += dt;
      if (this.runs[1]) { this.runs[1].timeMs = this.runs[0].timeMs; this.runs[1].kills = this.runs[0].kills; }
      for (const p of [...this.players]) p.update(time, dt);
      if (this.anyAlive) {
        this.updateRooms();
        this.updateWaves(dt);
        this.updatePickups(dt);
        this.updateInteract();
        this.updateRevive(dt);
      }
      this.snapTimer -= dt;
      if (this.snapTimer <= 0) { this.snapTimer = SNAP_MS; this.flushSnapshot(); }
    }
    this.drawHpBars();
    // parallax: the void scrolls slower than the floor so it feels far below
    const cam = this.cameras.main;
    for (const v of this.voidLayers) {
      v.layer.tilePositionX = cam.scrollX * v.k + (v.drift ? (time / 1000) * v.drift : 0);
      v.layer.tilePositionY = cam.scrollY * v.k;
    }
    if (this.ambient) {
      const c = this.cameras.main;
      this.ambient.setPosition(c.midPoint.x, c.midPoint.y);
    }

    Input.dash = false;
    Input.swap = false;
    Input.interact = false;
  }

  private drawHpBars() {
    const g = this.hpBars;
    g.clear();
    const bar = (cx: number, y: number, w: number, frac: number, elite: boolean) => {
      const x = cx - w / 2;
      g.fillStyle(0x000000, 0.7).fillRect(x - 1, y - 1, w + 2, 4);
      g.fillStyle(elite ? 0xff3050 : 0xe04848, 1).fillRect(x, y, w * frac, 2);
    };
    if (this.isGuest) {
      for (const e of this.net?.en ?? []) if (e[5]) bar(e[0], e[5], e[3], e[2] / 100, !!e[4]);
      return;
    }
    for (const e of this.liveEnemies()) {
      if (e.def.boss || e.hp >= e.maxHp || e.state === 'spawn') continue;
      const w = 14 * Math.max(1, e.baseScale);
      bar(e.x, e.y - e.displayHeight / 2 - 5, w, e.hp / e.maxHp, e.elite);
    }
  }
}
