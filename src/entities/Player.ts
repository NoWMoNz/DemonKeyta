import Phaser from 'phaser';
import { DEPTH } from '../game/constants';
import { Input } from '../systems/InputState';
import type { RunState } from '../systems/ProgressionSystem';
import { WEAPONS, WeaponDef } from '../data/weapons';
import { Audio } from '../audio/AudioEngine';
import { damp, angleTo } from '../utils/math';
import { playerAttack } from '../weapons/WeaponSystem';
import type { GameScene } from '../scenes/GameScene';

const BASE_SPEED = 92;
const DASH_SPEED = 300;
const DASH_TIME = 170;
export const DASH_CD = 950;
const IFRAMES = 1000;
const ARMOR_DELAY = 3500;
const ARMOR_TICK = 900;

/**
 * local:  this screen's hero, simulated here (solo, or player 1 on the host)
 * remote: player 2 on the host: moved by the guest's packets, everything else simulated here
 * proxy:  player 2 on the guest: moves locally for instant response, combat is decided by the host
 */
export type PlayerKind = 'local' | 'remote' | 'proxy';

/** What the guest sends about its hero ~30 times a second. */
export interface RemoteState {
  x: number; y: number; vx: number; vy: number; aim: number;
  dash: boolean; reading: boolean; seq: number;
}

export class Player extends Phaser.Physics.Arcade.Sprite {
  declare scene: GameScene;
  run: RunState;
  index: number;
  kind: PlayerKind;
  /** texture/animation prefix: 'hero' or 'hero2' */
  tex: string;
  weaponSprite: Phaser.GameObjects.Image;
  shadow: Phaser.GameObjects.Image;
  aim = 0;
  dashTime = 0;
  dashCd = 0;
  dashDir = 0;
  invuln = 0;
  attackCd = 0;
  sinceHit = 99999;
  armorTick = 0;
  recoil = 0;
  swing = 0;
  swingSign = 1;
  dead = false;
  vx = 0;
  vy = 0;
  /** reading a note on its own (co-op): controls locked, can't be hurt */
  reading = false;
  buffs = { rage: 0, haste: 0, shield: 0 };
  /** remote players: latest packet from the guest */
  remote: RemoteState | null = null;
  /** teleport counter so late packets from before a teleport are ignored */
  tpSeq = 0;
  private afterTimer = 0;
  private stepTimer = 0;
  private aura: Phaser.GameObjects.Image;
  private light: Phaser.GameObjects.Image;

  constructor(scene: GameScene, x: number, y: number, run: RunState, index = 0, kind: PlayerKind = 'local') {
    const tex = index === 1 ? 'hero2' : 'hero';
    super(scene, x, y, `${tex}_idle0`);
    this.tex = tex;
    this.index = index;
    this.kind = kind;
    this.run = run;
    scene.add.existing(this);
    scene.physics.add.existing(this);
    this.setDepth(DEPTH.ENTITY);
    const body = this.body as Phaser.Physics.Arcade.Body;
    body.setSize(8, 6).setOffset(4, 10);
    this.setOrigin(0.5, 0.6);
    this.shadow = scene.add.image(x, y + 6, 'shadow').setDepth(DEPTH.SHADOW);
    this.weaponSprite = scene.add.image(x, y, this.weapon.texture).setDepth(DEPTH.WEAPON);
    this.light = scene.add.image(x, y, 'glow').setDepth(DEPTH.FLOOR + 1).setBlendMode(Phaser.BlendModes.ADD).setTint(index === 1 ? 0xffd0f0 : 0xfff0d0).setAlpha(0.13).setScale(2.4);
    this.aura = scene.add.image(x, y, 'glow').setDepth(DEPTH.ENTITY - 1).setBlendMode(Phaser.BlendModes.ADD).setVisible(false).setScale(0.6);
    this.refreshWeapon();
    this.play(`${tex}_idle`);
  }

  get weapon(): WeaponDef {
    const id = this.run.weapons[this.run.slot] ?? this.run.weapons.find((w) => w) ?? 'sword';
    return WEAPONS[id];
  }

  get alive() { return !this.dead && this.active; }

  refreshWeapon() {
    const w = this.weapon;
    this.weaponSprite.setTexture(w.texture).setOrigin(w.originX, 0.5);
  }

  swapWeapon() {
    const other = 1 - this.run.slot;
    if (!this.run.weapons[other]) return;
    this.run.slot = other;
    this.refreshWeapon();
    this.attackCd = Math.min(this.attackCd, 120);
    if (this.kind === 'local') Audio.sfx('click');
    this.scene.events.emit('weapon-changed');
  }

  heal(n: number) {
    const before = this.run.hp;
    this.run.hp = Math.min(this.run.maxHp, this.run.hp + n);
    if (this.run.hp > before) {
      this.scene.fx.number(this.x, this.y - 8, `+${this.run.hp - before}`, '#7ee07a');
      this.scene.fx.heartBurst(this.x, this.y - 4, 6);
    }
  }

  hurt(amount: number, fromX: number, fromY: number) {
    if (this.dead || this.invuln > 0 || this.dashTime > 0 || this.scene.cutscene || this.reading) return false;
    this.sinceHit = 0;
    this.invuln = IFRAMES;
    const a = angleTo(fromX, fromY, this.x, this.y);
    const kx = Math.cos(a) * 140, ky = Math.sin(a) * 140;
    this.vx += kx;
    this.vy += ky;
    const fx = this.scene.fx;
    if (this.buffs.shield > 0) {
      this.buffs.shield = 0;
      fx.ringPulse(this.x, this.y, 0xf0c040, 0.8);
      fx.burst(this.x, this.y, 0xf0c040, 14);
      Audio.sfx('armorBreak');
      this.invuln = 600;
      this.scene.playerHurtFeedback(this, kx, ky, false);
      return true;
    }
    let dmg = amount;
    const r = this.run;
    if (r.armor > 0) {
      const absorbed = Math.min(r.armor, dmg);
      r.armor -= absorbed;
      dmg -= absorbed;
      Audio.sfx('armorBreak');
      fx.burst(this.x, this.y, 0x8fa8c8, 8);
    }
    if (dmg > 0) Audio.sfx('hurt');
    this.scene.playerHurtFeedback(this, kx, ky, dmg > 0);
    if (dmg > 0) r.hp = Math.max(0, r.hp - dmg);
    fx.number(this.x, this.y - 8, `-${amount}`, '#ff6060');
    this.flashWhite();
    if (r.hp <= 0) this.die();
    return true;
  }

  flashWhite() {
    this.setTintFill(0xffffff);
    this.scene.time.delayedCall(80, () => { if (!this.dead) this.clearTint(); });
  }

  /** notify=false: only the visuals (the guest mirrors a death decided by the host). */
  die(notify = true) {
    if (this.dead) return;
    this.dead = true;
    this.stop();
    this.setTexture(`${this.tex}_dead`);
    this.setVelocity(0, 0);
    this.vx = this.vy = 0;
    this.dashTime = 0;
    this.weaponSprite.setVisible(false);
    this.aura.setVisible(false);
    this.scene.tweens.add({ targets: this, angle: this.flipX ? -90 : 90, duration: 400, ease: 'Bounce.easeOut' });
    this.setTint(0x8080a0);
    if (notify) {
      this.scene.fx.burst(this.x, this.y, 0xe04848, 20);
      if (this.kind !== 'proxy') this.scene.onPlayerDeath(this);
    }
  }

  /** Back on their feet (co-op revive). */
  revive(hp?: number) {
    if (!this.dead) return;
    this.dead = false;
    if (hp !== undefined) this.run.hp = Math.min(this.run.maxHp, Math.max(1, hp));
    this.invuln = 2000;
    this.sinceHit = 0;
    this.scene.tweens.killTweensOf(this);
    this.setAngle(0).clearTint().setAlpha(1);
    this.weaponSprite.setVisible(true);
    this.play(`${this.tex}_idle`);
  }

  /** Movement/aim input for this hero (zero when locked). */
  private controls() {
    const s = this.scene;
    const locked = s.cutscene || this.reading || s.inputBlocked;
    if (locked) return { mx: 0, my: 0, locked };
    return { mx: Input.moveX + Input.touchMoveX, my: Input.moveY + Input.touchMoveY, locked };
  }

  update(_t: number, dt: number) {
    const sec = dt / 1000;
    this.shadow.setPosition(this.x, this.y + 6);
    this.light.setPosition(this.x, this.y + 2);
    if (this.dead) { this.setVelocity(0, 0); return; }
    const s = this.scene;
    const r = this.run;
    const remote = this.kind === 'remote';

    // timers
    this.dashCd -= dt;
    this.attackCd -= dt;
    this.invuln -= dt;
    this.sinceHit += dt;
    this.buffs.rage = Math.max(0, this.buffs.rage - dt);
    this.buffs.haste = Math.max(0, this.buffs.haste - dt);
    this.buffs.shield = Math.max(0, this.buffs.shield - dt);
    if (this.kind !== 'proxy') {
      if (this.sinceHit > ARMOR_DELAY && r.armor < r.maxArmor) {
        this.armorTick -= dt;
        if (this.armorTick <= 0) { r.armor++; this.armorTick = ARMOR_TICK; }
      } else this.armorTick = ARMOR_TICK;
    }

    let moving = false;
    let mx = 0, my = 0, locked = false;
    if (remote) {
      // follow the guest's own simulation of this hero
      const st = this.remote;
      if (st) {
        const far = Math.abs(st.x - this.x) + Math.abs(st.y - this.y) > 48;
        const k = far ? 1 : damp(30, sec);
        this.setPosition(this.x + (st.x - this.x) * k, this.y + (st.y - this.y) * k);
        this.vx = st.vx; this.vy = st.vy;
        this.aim = st.aim;
        this.reading = st.reading;
        if (st.dash) this.dashTime = Math.max(this.dashTime, 40);
      }
      this.setVelocity(0, 0);
      this.dashTime -= dt;
      if (this.dashTime > 0) {
        this.afterTimer -= dt;
        if (this.afterTimer <= 0) {
          this.afterTimer = 28;
          s.fx.local(() => s.fx.ghost(this.texture.key, this.x, this.y, { tint: 0xf07ac0, flipX: this.flipX, alpha: 0.5 }));
        }
      }
      moving = Math.hypot(this.vx, this.vy) > 20;
    } else {
      ({ mx, my, locked } = this.controls());
      const ml = Math.hypot(mx, my);
      if (ml > 1) { mx /= ml; my /= ml; }
      moving = ml > 0.1;

      const speed = BASE_SPEED * r.speedMul * (this.buffs.haste > 0 ? 1.3 : 1);
      if (this.dashTime > 0) {
        this.dashTime -= dt;
        this.vx = Math.cos(this.dashDir) * DASH_SPEED;
        this.vy = Math.sin(this.dashDir) * DASH_SPEED;
        this.afterTimer -= dt;
        if (this.afterTimer <= 0) {
          this.afterTimer = 28;
          s.fx.ghost(this.texture.key, this.x, this.y, { tint: this.index === 1 ? 0xf07ac0 : 0x6f9cf0, flipX: this.flipX, alpha: 0.5 });
        }
      } else {
        const k = damp(moving ? 20 : 14, sec);
        this.vx += (mx * speed - this.vx) * k;
        this.vy += (my * speed - this.vy) * k;
      }
      this.setVelocity(this.vx, this.vy);

      // aim
      if (!locked) {
        if (Input.usingTouch) {
          const target = s.aimTarget(this.x, this.y, 230);
          if (target) this.aim = angleTo(this.x, this.y, target.x, target.y);
          else if (moving) this.aim = Math.atan2(my, mx);
        } else {
          const p = s.input.activePointer;
          const wp = s.cameras.main.getWorldPoint(p.x, p.y);
          this.aim = angleTo(this.x, this.y - 2, wp.x, wp.y);
        }
      }
    }
    const facingLeft = Math.cos(this.aim) < 0;
    this.setFlipX(facingLeft);

    // animation
    const spd = Math.hypot(this.vx, this.vy);
    if (this.dashTime <= 0) {
      if (spd > 20) {
        if (this.anims.currentAnim?.key !== `${this.tex}_walk`) this.play(`${this.tex}_walk`);
        this.stepTimer -= dt;
        if (this.stepTimer <= 0 && !remote) {
          this.stepTimer = 260;
          s.fx.local(() => { Audio.sfx('step', 100); s.fx.dust(this.x, this.y + 7); });
        }
      } else if (this.anims.currentAnim?.key !== `${this.tex}_idle`) this.play(`${this.tex}_idle`);
    }
    if (this.invuln > 0 && this.dashTime <= 0) this.setAlpha(Math.floor(this.invuln / 80) % 2 ? 0.45 : 1);
    else this.setAlpha(1);

    // actions
    if (!remote && !locked) {
      if (Input.dash && this.dashCd <= 0) {
        this.dashTime = DASH_TIME;
        this.dashCd = DASH_CD * r.dashCdMul;
        this.dashDir = moving ? Math.atan2(my, mx) : this.aim;
        Audio.sfx('dash');
        s.fx.puff(this.x, this.y + 6, 4, 0xc0c0d0);
      }
      if (Input.swap) {
        if (this.kind === 'proxy') { s.proxyAction('swap'); Audio.sfx('click'); } else this.swapWeapon();
      }
      if ((Input.attack || Input.touchAttack) && this.attackCd <= 0) {
        const w = this.weapon;
        const atkSpeed = r.attackSpeed * (this.buffs.haste > 0 ? 1.3 : 1);
        this.attackCd = w.cooldown / atkSpeed;
        if (this.kind === 'proxy') {
          // instant feedback here; the host performs the real attack
          if (w.kind === 'melee') { this.swingSign *= -1; this.swing = (Phaser.Math.DegToRad(w.arc ?? 120) / 2) * this.swingSign; }
          else this.recoil = w.id === 'shotgun' ? 5 : w.id === 'crossbow' ? 3 : 2;
          Audio.sfx(w.sfx);
          s.proxyAction('atk', Math.round(this.aim * 1000) / 1000);
        } else playerAttack(s, this, w);
      }
    }

    // weapon sprite
    this.recoil *= Math.max(0, 1 - sec * 18);
    this.swing *= Math.max(0, 1 - sec * 14);
    const w = this.weapon;
    const ang = this.aim + this.swing * (facingLeft ? -1 : 1);
    const hold = w.holdDist - this.recoil;
    this.weaponSprite.setPosition(this.x + Math.cos(ang) * hold, this.y + 2 + Math.sin(ang) * hold);
    this.weaponSprite.setRotation(ang).setFlipY(facingLeft);
    this.weaponSprite.setDepth(Math.sin(this.aim) < -0.3 ? DEPTH.ENTITY - 0.5 : DEPTH.WEAPON);

    // buff aura
    const buffColor = this.buffs.rage > 0 ? 0xff4040 : this.buffs.haste > 0 ? 0x40c0ff : this.buffs.shield > 0 ? 0xf0c040 : -1;
    this.aura.setVisible(buffColor >= 0).setPosition(this.x, this.y);
    if (buffColor >= 0) this.aura.setTint(buffColor).setAlpha(0.35 + Math.sin(_t / 120) * 0.1);
  }

  /** Host: the guest's hero attacks (the guest already played the swing and sound). */
  remoteAttack(aim: number) {
    if (this.dead || this.scene.cutscene || this.reading) return;
    const w = this.weapon;
    const atkSpeed = this.run.attackSpeed * (this.buffs.haste > 0 ? 1.3 : 1);
    // ignore anything much faster than the weapon allows (with some slack for network jitter)
    if (this.attackCd > (w.cooldown / atkSpeed) * 0.5) return;
    this.attackCd = w.cooldown / atkSpeed;
    this.aim = aim;
    playerAttack(this.scene, this, w);
  }

  destroy(fromScene?: boolean) {
    this.weaponSprite?.destroy();
    this.shadow?.destroy();
    this.aura?.destroy();
    this.light?.destroy();
    super.destroy(fromScene);
  }
}
