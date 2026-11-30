import Phaser from 'phaser';

/**
 * World replication for online co-op.
 *
 * Host: every Image / Sprite / Rectangle created in the GameScene after setup gets a network id.
 * A snapshot lists the transform of every visible tracked object, plus its look (texture, tint, depth...)
 * only when that changed. Static scenery is generated identically on both sides from the stage seed,
 * and effects are sent as events, so only moving things travel over the wire.
 *
 * Guest: keeps one plain Image/Rectangle per id and interpolates between snapshots.
 */

type GO = Phaser.GameObjects.GameObject & Phaser.GameObjects.Components.Visible & Phaser.GameObjects.Components.AlphaSingle
  & Phaser.GameObjects.Components.Transform & Phaser.GameObjects.Components.Depth & { __nid?: number };
type Look = (string | number)[];

export interface Snapshot {
  /** stage seed, so stale packets from a previous stage are ignored */
  s: number;
  /** [id, x*10, y*10, rot*100, scaleX*100, scaleY*100, alpha*100] per visible object */
  o: number[][];
  /** changed looks: id -> look */
  a: Record<number, Look>;
  /** destroyed ids */
  d: number[];
  /** events since the last snapshot, in order */
  ev: unknown[][];
  /** game state (players, boss, rooms...) */
  g: unknown;
}

const isImage = (go: Phaser.GameObjects.GameObject) => go.type === 'Image' || go.type === 'Sprite';
const r2 = (v: number) => Math.round(v * 100) / 100;

function lookOf(go: GO): Look | null {
  if (isImage(go)) {
    const im = go as unknown as Phaser.GameObjects.Image;
    const frame = im.frame.name === '__BASE' ? 0 : im.frame.name;
    return ['i', im.texture.key, frame, im.tintTopLeft, im.tintFill ? 1 : 0, (im.flipX ? 1 : 0) | (im.flipY ? 2 : 0),
      im.blendMode as number, im.depth, r2(im.originX), r2(im.originY)];
  }
  if (go.type === 'Rectangle') {
    const r = go as unknown as Phaser.GameObjects.Rectangle;
    return ['r', r.width, r.height, r.fillColor, r2(r.fillAlpha), r.blendMode as number, r.depth, r2(r.originX), r2(r.originY)];
  }
  return null;
}

export class MirrorHost {
  private tracked = new Set<GO>();
  private next = 0;
  private skip = 0;
  private looks = new Map<number, string>();
  private destroyed: number[] = [];
  private events: unknown[][] = [];

  constructor(private scene: Phaser.Scene) {
    const onAdd = (go: GO) => this.added(go);
    scene.events.on(Phaser.Scenes.Events.ADDED_TO_SCENE, onAdd);
    scene.events.once('shutdown', () => scene.events.off(Phaser.Scenes.Events.ADDED_TO_SCENE, onAdd));
  }

  private added(go: GO) {
    if (this.skip > 0 || go.__nid !== undefined) return;
    if (!isImage(go) && go.type !== 'Rectangle') return;
    const id = ++this.next;
    go.__nid = id;
    this.tracked.add(go);
    go.once(Phaser.GameObjects.Events.DESTROY, () => {
      this.tracked.delete(go);
      this.looks.delete(id);
      this.destroyed.push(id);
    });
  }

  /** Objects created inside fn are not replicated (the partner makes its own copy). */
  quiet<T>(fn: () => T): T {
    this.skip++;
    try { return fn(); } finally { this.skip--; }
  }

  /** Objects created inside fn ARE replicated, even inside quiet() (chests and bosses placed with the scenery). */
  track<T>(fn: () => T): T {
    const prev = this.skip;
    this.skip = 0;
    try { return fn(); } finally { this.skip = prev; }
  }

  event(...ev: unknown[]) {
    this.events.push(ev);
    if (this.events.length > 400) this.events.splice(0, this.events.length - 400);
  }

  dropEvents() { this.events = []; }

  /** Re-send every look (after the guest (re)loads the stage). */
  resync() { this.looks.clear(); }

  snapshot(seed: number, g: unknown): Snapshot {
    const o: number[][] = [];
    const a: Record<number, Look> = {};
    for (const go of this.tracked) {
      if (!go.visible || go.alpha < 0.01 || !go.active && go.type !== 'Rectangle') continue;
      const id = go.__nid!;
      const look = lookOf(go);
      if (!look) continue;
      const key = look.join(',');
      if (this.looks.get(id) !== key) { this.looks.set(id, key); a[id] = look; }
      o.push([id, Math.round(go.x * 10), Math.round(go.y * 10), Math.round(go.rotation * 100),
        Math.round(go.scaleX * 100), Math.round(go.scaleY * 100), Math.round(go.alpha * 100)]);
    }
    const snap: Snapshot = { s: seed, o, a, d: this.destroyed, ev: this.events, g };
    this.destroyed = [];
    this.events = [];
    return snap;
  }
}

interface Ghost {
  go: Phaser.GameObjects.Image | Phaser.GameObjects.Rectangle;
  kind: string;
  fx: number; fy: number; fr: number;
  tx: number; ty: number; tr: number;
}

export class MirrorGuest {
  private objs = new Map<number, Ghost>();
  private looks = new Map<number, Look>();
  private t0 = 0;
  private interval = 50;
  private lastRecv = 0;
  /** set when a snapshot referenced an object we know nothing about */
  missing = false;

  constructor(private scene: Phaser.Scene) {}

  apply(snap: Snapshot) {
    const now = this.scene.time.now;
    if (this.lastRecv) this.interval = Phaser.Math.Clamp(this.interval * 0.8 + (now - this.lastRecv) * 0.2, 30, 120);
    this.lastRecv = now;
    this.t0 = now;

    for (const id of snap.d) {
      this.objs.get(id)?.go.destroy();
      this.objs.delete(id);
      this.looks.delete(id);
    }
    for (const [ids, look] of Object.entries(snap.a)) {
      const id = Number(ids);
      this.looks.set(id, look);
      const g = this.objs.get(id);
      if (g && g.kind === look[0]) this.style(g, look);
      else if (g) { g.go.destroy(); this.objs.delete(id); }
    }
    const seen = new Set<number>();
    for (const o of snap.o) {
      const [id, x10, y10, r100, sx, sy, al] = o;
      let g = this.objs.get(id);
      if (!g) {
        const look = this.looks.get(id);
        if (!look) { this.missing = true; continue; }
        g = this.create(look);
        this.objs.set(id, g);
        g.tx = g.fx = x10 / 10; g.ty = g.fy = y10 / 10; g.tr = g.fr = r100 / 100;
        g.go.setVisible(false);
      }
      seen.add(id);
      const x = x10 / 10, y = y10 / 10, r = r100 / 100;
      if (!g.go.visible || Math.abs(x - g.tx) + Math.abs(y - g.ty) > 64) {
        // first sighting or a teleport: snap instead of sliding across the map
        g.fx = x; g.fy = y; g.fr = r;
      } else {
        g.fx = g.go.x; g.fy = g.go.y; g.fr = g.go.rotation;
      }
      g.tx = x; g.ty = y; g.tr = r;
      g.go.setVisible(true).setScale(sx / 100, sy / 100).setAlpha(al / 100);
    }
    for (const [id, g] of this.objs) if (!seen.has(id)) g.go.setVisible(false);
  }

  private create(look: Look): Ghost {
    const s = this.scene;
    const go = look[0] === 'i'
      ? s.add.image(0, 0, String(look[1]), look[2] || undefined)
      : s.add.rectangle(0, 0, 1, 1, 0xffffff, 1);
    const g: Ghost = { go, kind: String(look[0]), fx: 0, fy: 0, fr: 0, tx: 0, ty: 0, tr: 0 };
    this.style(g, look);
    return g;
  }

  private style(g: Ghost, look: Look) {
    if (look[0] === 'i') {
      const im = g.go as Phaser.GameObjects.Image;
      const [, tex, frame, tint, fill, flags, blend, depth, ox, oy] = look as [string, string, string | number, number, number, number, number, number, number, number];
      if (im.texture.key !== tex || (frame && im.frame.name !== String(frame))) {
        if (this.scene.textures.exists(tex)) im.setTexture(tex, frame || undefined);
      }
      if (fill) im.setTintFill(tint);
      else if (tint !== 0xffffff) im.setTint(tint);
      else im.clearTint();
      im.setFlip(!!(flags & 1), !!(flags & 2)).setBlendMode(blend).setDepth(depth).setOrigin(ox, oy);
    } else {
      const r = g.go as Phaser.GameObjects.Rectangle;
      const [, w, h, color, alpha, blend, depth, ox, oy] = look as [string, number, number, number, number, number, number, number, number];
      r.setSize(w, h).setFillStyle(color, alpha).setBlendMode(blend).setDepth(depth).setOrigin(ox, oy);
    }
  }

  /** Slide every object toward its latest position. */
  update() {
    const k = Phaser.Math.Clamp((this.scene.time.now - this.t0) / this.interval, 0, 1);
    for (const g of this.objs.values()) {
      if (!g.go.visible) continue;
      let dr = g.tr - g.fr;
      while (dr > Math.PI) dr -= Math.PI * 2;
      while (dr < -Math.PI) dr += Math.PI * 2;
      g.go.setPosition(g.fx + (g.tx - g.fx) * k, g.fy + (g.ty - g.fy) * k);
      g.go.rotation = g.fr + dr * k;
    }
  }

  clear() {
    for (const g of this.objs.values()) g.go.destroy();
    this.objs.clear();
    this.looks.clear();
  }
}
