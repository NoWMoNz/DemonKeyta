import Phaser from 'phaser';
import { GAME_W, GAME_H, TEXT_COLORS } from '../game/constants';
import { Button, text, keyboardMenu } from '../ui/widgets';
import { Progress, RunState } from '../systems/ProgressionSystem';
import { STAGES } from '../data/stages';
import { Audio } from '../audio/AudioEngine';
import { Coop } from '../net/Coop';

const QUIPS = [
  'ราชินีปีศาจไม่ได้สังเกตด้วยซ้ำ',
  'ที่ไหนสักแห่ง สไลม์กำลังหัวเราะเยาะเจ้าอยู่',
  'พระราชา "ไม่ได้โกรธ แค่ผิดหวัง"',
  'ทิป: ตอนแดช จะไม่โดนดาเมจชั่วครู่!',
  'ทิป: ดาบฟันกระสุนศัตรูทิ้งได้!',
  'ทิป: วงกลมสีแดงจะระเบิด อย่ายืนอยู่ในนั้น',
  'ทิป: เกราะจะฟื้นเองถ้าไม่โดนตีสักพัก',
];

export class GameOverScene extends Phaser.Scene {
  private run!: RunState;
  private atBoss = false;
  constructor() { super('GameOver'); }

  init(data: { run: RunState; atBoss?: boolean }) { this.run = data.run; this.atBoss = !!data.atBoss; }

  create() {
    this.cameras.main.fadeIn(600);
    this.add.rectangle(0, 0, GAME_W, GAME_H, 0x0a0408).setOrigin(0);
    this.add.particles(0, 0, 'px', {
      x: { min: 0, max: GAME_W }, y: -4, speedY: { min: 20, max: 50 }, lifespan: 9000, scale: { start: 1, end: 0.5 },
      alpha: { start: 0.6, end: 0 }, frequency: 80, tint: 0x802030,
    });
    const heroes = Coop.active ? ['hero_dead', 'hero2_dead'] : ['hero_dead'];
    heroes.forEach((tex, i) => {
      const x = GAME_W / 2 + (i - (heroes.length - 1) / 2) * 70;
      this.add.image(x, 140, 'shadow').setScale(4);
      this.add.image(x, 120, tex).setScale(4).setAngle(90).setTint(0x9090a0);
    });
    const title = text(this, GAME_W / 2, 50, Coop.active ? 'ล้มทั้งคู่เลย' : 'คุณตายแล้ว', 24, TEXT_COLORS.red, { stroke: '#000', strokeThickness: 6 }).setOrigin(0.5).setScale(2).setAlpha(0);
    this.tweens.add({ targets: title, scale: 1, alpha: 1, duration: 600, ease: 'Bounce.easeOut' });
    const r = this.run;
    const mins = Math.floor(r.timeMs / 60000), secs = Math.floor((r.timeMs % 60000) / 1000);
    text(this, GAME_W / 2, 170, `ไปถึง: ${STAGES[r.stage].name}`, 8, TEXT_COLORS.white).setOrigin(0.5);
    text(this, GAME_W / 2, 186, `ฆ่า: ${r.kills}    เวลา: ${mins}:${String(secs).padStart(2, '0')}`, 8, TEXT_COLORS.gray).setOrigin(0.5);
    text(this, GAME_W / 2, 208, Phaser.Utils.Array.GetRandom(QUIPS), 8, TEXT_COLORS.purple).setOrigin(0.5);

    const buttons: Button[] = [];
    let y = 244;
    if (Coop.active) {
      this.coopButtons(y);
      Audio.playMusic('sad');
      return;
    }
    const bossRun = this.atBoss ? Progress.restoreBossCheckpoint() : null;
    if (bossRun) {
      buttons.push(new Button(this, GAME_W / 2, y, 'สู้บอสใหม่', () => this.scene.start('Game', { run: bossRun, toBoss: true }), 220));
      y += 32;
    }
    buttons.push(new Button(this, GAME_W / 2, y, 'เริ่มด่านนี้ใหม่', () => {
      const run = Progress.restoreCheckpoint();
      this.scene.start('Game', { run: run ?? undefined });
    }, 220));
    y += 32;
    buttons.push(new Button(this, GAME_W / 2, y, 'เมนูหลัก', () => this.scene.start('Menu'), 220, 26, 0x3a1a2a));
    keyboardMenu(this, buttons);
    Audio.playMusic('sad');
  }

  /** Online co-op: the host chooses for both; the guest waits (or leaves). */
  private coopButtons(y: number) {
    const buttons: Button[] = [];
    const menu = () => { Coop.end(); this.scene.start('Menu'); };
    if (Coop.isHost) {
      const boss = this.atBoss ? Coop.restoreBoss() : null;
      if (boss) { buttons.push(new Button(this, GAME_W / 2, y, 'สู้บอสใหม่ (ทั้งคู่)', () => Coop.startStage(boss, true), 220)); y += 32; }
      buttons.push(new Button(this, GAME_W / 2, y, 'เริ่มด่านนี้ใหม่ (ทั้งคู่)', () => Coop.startStage(Coop.restore() ?? Coop.newRuns()), 220));
      y += 32;
    } else {
      const t = text(this, GAME_W / 2, y, 'รอคู่หูเลือกว่าจะลองใหม่...', 8, TEXT_COLORS.pink).setOrigin(0.5);
      this.tweens.add({ targets: t, alpha: 0.4, duration: 600, yoyo: true, repeat: -1 });
      y += 32;
    }
    buttons.push(new Button(this, GAME_W / 2, y, 'ออกไปเมนูหลัก', menu, 220, 26, 0x3a1a2a));
    keyboardMenu(this, buttons);
  }
}
