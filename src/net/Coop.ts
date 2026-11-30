import Phaser from 'phaser';
import { Net } from './Net';
import { RunState, newRun, Progress } from '../systems/ProgressionSystem';
import type { WeaponId } from '../data/weapons';

/** Data the host hands to both GameScenes when a stage starts. */
export interface CoopStart {
  run: RunState; // player 1 (host)
  run2: RunState; // player 2 (guest)
  seed: number;
  toBoss?: boolean;
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const full = (r: RunState): RunState => ({ ...newRun(), ...clone(r), hp: r.maxHp, armor: r.maxArmor });

/**
 * Online co-op session: scene flow shared by both players and the co-op save.
 * The host decides every scene change; the guest follows.
 */
export const Coop = {
  active: false,
  game: null as Phaser.Game | null,
  /** host only: the perk the guest picked for the next stage */
  perk2: null as string | null,
  onPerk2: null as (() => void) | null,
  unsubs: [] as (() => void)[],

  get isHost() { return this.active && Net.isHost; },
  get isGuest() { return this.active && Net.isGuest; },

  /** Start the session once both players are connected. */
  begin() {
    this.end(false);
    this.active = true;
    this.perk2 = null;
    const on = (t: string, h: (d: any) => void) => this.unsubs.push(Net.on(t, h)); // eslint-disable-line @typescript-eslint/no-explicit-any
    if (Net.isGuest) {
      on('start', (d: CoopStart) => this.switchTo('Game', d));
      on('intro', (d: { run2: RunState }) => this.switchTo('Intro', { run: d.run2 }));
      on('over', (d: { run2: RunState; atBoss: boolean }) => this.switchTo('GameOver', { run: d.run2, atBoss: d.atBoss }));
      on('ending', (d: { run2: RunState; weapon: WeaponId }) => this.switchTo('Ending', { run: d.run2, weapon: d.weapon }));
    } else {
      on('perk', (id: string) => { this.perk2 = id; this.onPerk2?.(); });
    }
    Net.onLost = () => this.lost();
  },

  /** Leave the session (and close the connection). */
  end(closeNet = true) {
    this.unsubs.forEach((u) => u());
    this.unsubs = [];
    this.active = false;
    this.onPerk2 = null;
    Net.onLost = null;
    if (closeNet) Net.leave();
  },

  lostHandlers: [] as (() => boolean)[],
  /** A scene may handle a lost partner itself (return true), e.g. the host keeps playing solo. */
  onLostPartner(h: () => boolean) {
    this.lostHandlers.push(h);
    return () => { this.lostHandlers = this.lostHandlers.filter((x) => x !== h); };
  },

  lost() {
    const mgr = this.game?.scene;
    // the ending plays on its own: let it finish
    if (mgr?.isActive('Ending')) { this.end(); return; }
    for (const h of [...this.lostHandlers]) if (h()) { this.end(); return; }
    this.end();
    this.switchTo('Menu', { msg: 'การเชื่อมต่อกับคู่หูหลุด' });
  },

  /** Stop every running scene and start one. */
  switchTo(key: string, data?: object) {
    const mgr = this.game?.scene;
    if (!mgr) return;
    // SceneManager.stop() acts immediately: never shut a scene down in the middle of its own update
    queueMicrotask(() => {
      for (const s of mgr.getScenes(false)) {
        const k = s.scene.key;
        if (k === key) continue;
        if (mgr.isActive(k) || mgr.isPaused(k) || mgr.isSleeping(k)) mgr.stop(k);
      }
      if (mgr.isActive(key) || mgr.isPaused(key)) mgr.stop(key);
      mgr.start(key, data);
    });
  },

  // ------------------------------------------------------------------ host side flow
  newRuns(): RunState[] { return [newRun(), newRun()]; },

  playIntro(runs: RunState[]) {
    Progress.data.coopSnapshot = null;
    Progress.save();
    Net.send('intro', { run2: runs[1] });
    this.switchTo('Intro', { run: runs[0], run2: runs[1] });
  },

  startStage(runs: RunState[], toBoss = false) {
    const d: CoopStart = { run: runs[0], run2: runs[1], seed: (Math.random() * 0xffffffff) >>> 0, toBoss };
    Net.send('start', d);
    this.switchTo('Game', d);
  },

  gameOver(runs: RunState[], atBoss: boolean) {
    Net.send('over', { run2: runs[1], atBoss });
    this.switchTo('GameOver', { run: runs[0], atBoss });
  },

  ending(runs: RunState[], weapons: WeaponId[]) {
    Net.send('ending', { run2: runs[1], weapon: weapons[1] });
    this.switchTo('Ending', { run: runs[0], weapon: weapons[0] });
  },

  // ------------------------------------------------------------------ co-op save (host's browser)
  checkpoint(runs: RunState[]) {
    Progress.data.coopSnapshot = clone(runs);
    Progress.data.coopBossSnapshot = null;
    Progress.save();
  },
  bossCheckpoint(runs: RunState[]) {
    Progress.data.coopBossSnapshot = clone(runs);
    Progress.save();
  },
  restore(): RunState[] | null {
    const s = Progress.data.coopSnapshot;
    return s && s.length === 2 ? s.map(full) : null;
  },
  restoreBoss(): RunState[] | null {
    const s = Progress.data.coopBossSnapshot;
    return s && s.length === 2 ? s.map(full) : null;
  },
};
