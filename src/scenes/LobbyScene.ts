import Phaser from 'phaser';
import { GAME_W, GAME_H, TEXT_COLORS } from '../game/constants';
import { Button, text, drawPanel, keyboardMenu } from '../ui/widgets';
import { setTextAuto } from '../ui/thai';
import { Audio } from '../audio/AudioEngine';
import { Net } from '../net/Net';
import { Coop } from '../net/Coop';
import { STAGES } from '../data/stages';

/** Online co-op lobby: create a room (and share its code) or join one. */
export class LobbyScene extends Phaser.Scene {
  private status!: Phaser.GameObjects.Text;
  private ui: Phaser.GameObjects.GameObject[] = [];
  private input_: HTMLInputElement | null = null;
  private joinCode = '';
  private blink: Phaser.Time.TimerEvent | null = null;

  constructor() { super('Lobby'); }

  init(data: { join?: string }) { this.joinCode = (data?.join ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5); }

  create() {
    this.ui = [];
    this.cameras.main.fadeIn(300);
    Audio.playMusic('menu');
    this.add.image(0, 0, 'menu_bg').setOrigin(0).setDisplaySize(GAME_W, GAME_H).setTint(0x6a5a8a);
    this.add.rectangle(0, 0, GAME_W, GAME_H, 0x05030a, 0.55).setOrigin(0);
    const g = this.add.graphics();
    drawPanel(g, GAME_W / 2 - 200, 24, 400, GAME_H - 48, 0x150f24, 0xc04a9a, 0.97);
    const a = this.add.image(GAME_W / 2 - 40, 58, 'hero_idle0').setScale(3);
    const b = this.add.image(GAME_W / 2 + 40, 58, 'hero2_idle0').setScale(3).setFlipX(true);
    this.tweens.add({ targets: [a, b], y: 55, duration: 500, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
    const heart = this.add.image(GAME_W / 2, 52, 'heart').setScale(1.5);
    this.tweens.add({ targets: heart, scale: 1.9, duration: 400, yoyo: true, repeat: -1 });
    text(this, GAME_W / 2, 92, 'เล่นออนไลน์ 2 คน', 16, TEXT_COLORS.gold, { stroke: '#000', strokeThickness: 4 }).setOrigin(0.5);
    text(this, GAME_W / 2, 116, 'สองผู้กล้าบุกปราสาทด้วยกัน คนละเครื่อง ผ่านอินเทอร์เน็ต', 8, TEXT_COLORS.gray).setOrigin(0.5);
    this.status = text(this, GAME_W / 2, GAME_H - 52, '', 8, TEXT_COLORS.pink).setOrigin(0.5);

    this.events.once('shutdown', () => this.removeInput());
    if (this.joinCode) this.doJoin(this.joinCode);
    else this.showChoice();
  }

  private clearUi() {
    this.blink?.remove();
    this.blink = null;
    this.ui.forEach((o) => o.destroy());
    this.ui = [];
    this.removeInput();
    this.input.keyboard?.removeAllListeners();
  }

  private say(msg: string, color: string = TEXT_COLORS.pink) { setTextAuto(this.status, msg, 8).setColor(color); }

  private back() {
    Coop.end();
    this.scene.start('Menu');
  }

  private showChoice() {
    this.clearUi();
    this.say('คนหนึ่ง "สร้างห้อง" แล้วส่งรหัสให้อีกคน "เข้าร่วมห้อง"', TEXT_COLORS.gray);
    const btns = [
      new Button(this, GAME_W / 2, 160, 'สร้างห้อง', () => this.doHost(), 220, 28, 0x50204a),
      new Button(this, GAME_W / 2, 196, 'เข้าร่วมห้อง', () => this.showJoin(), 220, 28),
      new Button(this, GAME_W / 2, 240, 'กลับ', () => this.back(), 160, 24, 0x3a1a2a),
    ];
    this.ui.push(...btns);
    keyboardMenu(this, btns);
    this.input.keyboard?.once('keydown-ESC', () => this.back());
  }

  // ------------------------------------------------------------------ host
  private async doHost() {
    this.clearUi();
    this.say('กำลังสร้างห้อง...');
    this.ui.push(new Button(this, GAME_W / 2, GAME_H - 80, 'ยกเลิก', () => this.back(), 140, 22, 0x3a1a2a));
    let code: string;
    try {
      code = await Net.host(() => this.partnerJoined());
    } catch {
      this.say('สร้างห้องไม่สำเร็จ ลองเช็กอินเทอร์เน็ตแล้วลองใหม่', TEXT_COLORS.red);
      return;
    }
    if (!this.scene.isActive()) return;
    this.ui.push(text(this, GAME_W / 2, 140, 'รหัสห้อง', 8, TEXT_COLORS.gray).setOrigin(0.5));
    const big = text(this, GAME_W / 2, 168, code, 24, TEXT_COLORS.white, { stroke: '#000', strokeThickness: 6 }).setOrigin(0.5);
    this.ui.push(big);
    const link = `${location.origin}${location.pathname}?room=${code}`;
    const copy = new Button(this, GAME_W / 2, 208, 'คัดลอกลิงก์ชวนคู่หู', () => {
      navigator.clipboard?.writeText(link).then(
        () => copy.setLabel('คัดลอกแล้ว! ส่งให้คู่หูได้เลย'),
        () => copy.setLabel(`รหัส: ${code}`),
      );
    }, 240, 26, 0x50204a);
    this.ui.push(copy);
    this.say('รอคู่หูเข้าห้อง... (ส่งรหัสหรือลิงก์ให้คู่หู)');
    this.blink = this.time.addEvent({ delay: 500, loop: true, callback: () => big.setAlpha(big.alpha === 1 ? 0.75 : 1) });
  }

  private partnerJoined() {
    if (!this.scene.isActive()) return;
    Coop.begin();
    this.clearUi();
    Audio.sfx('heart');
    this.cameras.main.flash(250, 255, 200, 230);
    this.say('คู่หูเข้ามาแล้ว! พร้อมลุยกันเลย', TEXT_COLORS.green);
    const saved = Coop.restore();
    const btns: Button[] = [];
    let y = 160;
    if (saved) {
      btns.push(new Button(this, GAME_W / 2, y, `เล่นต่อ: ${STAGES[saved[0].stage].name}`, () => Coop.startStage(saved), 240, 28, 0x50204a));
      y += 36;
    }
    btns.push(new Button(this, GAME_W / 2, y, 'เริ่มเกมใหม่ด้วยกัน', () => Coop.playIntro(Coop.newRuns()), 240, 28));
    btns.push(new Button(this, GAME_W / 2, y + 44, 'ออก', () => this.back(), 140, 22, 0x3a1a2a));
    this.ui.push(...btns);
    keyboardMenu(this, btns);
  }

  // ------------------------------------------------------------------ guest
  private showJoin(prefill = '') {
    this.clearUi();
    this.say('ใส่รหัสห้อง 5 ตัวที่คู่หูส่งมา', TEXT_COLORS.gray);
    this.ui.push(text(this, GAME_W / 2, 140, 'รหัสห้อง', 8, TEXT_COLORS.gray).setOrigin(0.5));
    const box = this.add.graphics();
    drawPanel(box, GAME_W / 2 - 80, 152, 160, 34, 0x07050c, 0xf0c040, 1);
    this.ui.push(box);
    const inp = this.makeInput(GAME_W / 2, 169, 150, 28);
    inp.value = prefill;
    const go = () => {
      const code = inp.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 5) { this.say('รหัสต้องมี 5 ตัวนะ', TEXT_COLORS.red); return; }
      this.doJoin(code);
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); e.stopPropagation(); });
    this.ui.push(new Button(this, GAME_W / 2, 212, 'เข้าร่วม', go, 160, 26, 0x50204a));
    this.ui.push(new Button(this, GAME_W / 2, 248, 'กลับ', () => this.showChoice(), 120, 22, 0x3a1a2a));
    setTimeout(() => inp.focus(), 50);
  }

  private async doJoin(code: string) {
    this.clearUi();
    this.say(`กำลังเข้าห้อง ${code}...`);
    this.ui.push(new Button(this, GAME_W / 2, GAME_H - 80, 'ยกเลิก', () => this.back(), 140, 22, 0x3a1a2a));
    try {
      await Net.join(code);
    } catch (e) {
      if (!this.scene.isActive()) return;
      const type = (e as { type?: string })?.type;
      this.showJoin(code);
      this.say(type === 'peer-unavailable' ? 'ไม่พบห้องนี้ เช็กรหัสอีกที (หรือให้คู่หูสร้างห้องใหม่)' : 'เชื่อมต่อไม่สำเร็จ ลองใหม่ หรือลองเปลี่ยนไปใช้ Wi-Fi', TEXT_COLORS.red);
      return;
    }
    if (!this.scene.isActive()) { Net.leave(); return; }
    Coop.begin();
    this.clearUi();
    Audio.sfx('heart');
    this.cameras.main.flash(250, 255, 200, 230);
    const t = text(this, GAME_W / 2, 170, 'เข้าห้องแล้ว!', 16, TEXT_COLORS.green, { stroke: '#000', strokeThickness: 4 }).setOrigin(0.5);
    this.ui.push(t);
    this.say('รอคู่หูกดเริ่มเกม...');
    this.ui.push(new Button(this, GAME_W / 2, 230, 'ออก', () => this.back(), 140, 22, 0x3a1a2a));
  }

  // ------------------------------------------------------------------ DOM text input over the canvas
  private makeInput(cx: number, cy: number, w: number, h: number) {
    this.removeInput();
    const el = document.createElement('input');
    el.type = 'text';
    el.maxLength = 5;
    el.autocomplete = 'off';
    el.spellcheck = false;
    el.setAttribute('autocapitalize', 'characters');
    el.className = 'room-input';
    document.body.appendChild(el);
    this.input_ = el;
    // keys typed into the box must not reach the game (WASD/E/Q are captured for gameplay)
    this.input.keyboard?.disableGlobalCapture();
    const place = () => {
      const r = this.game.canvas.getBoundingClientRect();
      const k = r.width / GAME_W;
      Object.assign(el.style, {
        left: `${r.left + (cx - w / 2) * k}px`, top: `${r.top + (cy - h / 2) * k}px`,
        width: `${w * k}px`, height: `${h * k}px`, fontSize: `${Math.round(16 * k)}px`,
      });
    };
    place();
    this.scale.on('resize', place);
    el.addEventListener('input', () => { el.value = el.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
    (el as HTMLInputElement & { __place?: () => void }).__place = place;
    return el;
  }

  private removeInput() {
    const el = this.input_ as (HTMLInputElement & { __place?: () => void }) | null;
    if (!el) return;
    if (el.__place) this.scale.off('resize', el.__place);
    el.remove();
    this.input_ = null;
    this.input.keyboard?.enableGlobalCapture();
  }
}
