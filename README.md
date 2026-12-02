# The Hero Was Not Invited

A 2D top-down action roguelite with a romantic-comedy twist, built with Phaser 3, TypeScript and Vite.
Every sprite, tile, sound effect and music track is original and generated in code, so there are no asset licenses to worry about.

> Spoiler warning for players: don't read `src/data/story.ts` or `src/scenes/EndingScene.ts` before finishing the game.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173 (also on your LAN, so you can test on a phone)
```

## Build for production

```bash
npm run build      # type-checks, then bundles into dist/
npm run preview    # serve the built version locally
```

The `dist/` folder is a static site. To deploy on Vercel, import the repo (the Vite preset is detected automatically) or run `npx vercel` in this folder. Netlify, GitHub Pages and any static host also work.

## Personalize it (recommended)

Open `src/data/story.ts`:

| Constant     | What it does                                                         |
| ------------ | -------------------------------------------------------------------- |
| `QUEEN_NAME` | The Demon Queen's name (boss bar, dialogue, credits)                 |
| `LOVER_NAME` | The mystery guy revealed in the ending (you!)                        |
| `GIFT_FOR`   | Dedication line in the final credits                                 |
| `MADE_BY`    | Your credit line                                                     |

All the dialogue (intro, notes, boss lines, the ending script and the credits) is in the same file, in Thai.
Thai text automatically uses the Kanit font with Thai-aware line wrapping (`src/ui/thai.ts`).

### Photos
Real photos are used as dialogue portraits and in the ending (a polaroid moment after the hug, the credits and the final card).
They live in `public/assets/photos/`; the original photos in `picture/` are not shipped:

| File | Used for |
| --- | --- |
| `queen.jpg`, `queen_cry.jpg`, `queen_love.jpg` | Queen portraits: normal / crying / in love (60x60) |
| `lover.jpg`, `lover_happy.jpg` | Lover portraits (60x60) |
| `card_queen.jpg`, `card_lover.jpg` | Polaroids in the ending (100x120) |

Replace any file with another image of the same size and name. If a file is missing, the game falls back to the pixel-art sprite.
Note: anything in `public/` is publicly downloadable once the game is deployed.
Character colors (hair, outfit, eyes) are the palettes `QUEEN_PAL`, `LOVER_PAL` and `HERO_PAL` in `src/art/sprites.ts`.

## Controls

| Action        | Desktop                       | Mobile                     |
| ------------- | ----------------------------- | -------------------------- |
| Move          | WASD / arrow keys             | Left-side virtual joystick |
| Aim           | Mouse                         | Auto-aims nearest enemy    |
| Attack        | Left click (hold)             | ATK button (hold)          |
| Dash          | Space / Shift / right click   | DASH button                |
| Swap weapon   | Q / mouse wheel / 1-2         | SWAP button                |
| Interact      | E                             | USE button (contextual)    |
| Pause         | Esc / P / pause button        | Pause button               |

## Online co-op (2 players, 2 devices)

Main menu → **เล่นออนไลน์ 2 คน**.

1. One player picks **สร้างห้อง** and gets a 5-letter room code (or copies an invite link, `?room=CODE`).
2. The other picks **เข้าร่วมห้อง** and types the code, or just opens the invite link.
3. The room creator starts a new game (or continues the last co-op save).

How it plays:
- Player 2 is a second hero in a rose-and-gold outfit. Both use the normal controls on their own device.
- Monsters target the nearest hero and have more HP (x1.45, bosses x1.6).
- When a room locks, a hero who stayed outside is pulled in.
- A hero at 0 HP falls instead of dying. The partner stands next to them for about 2 seconds to revive them; clearing the room also revives them. Game over only happens when both are down.
- Each player picks their own perk between stages. Notes are read on your own screen only.
- The pause menu does not stop the world for your partner. Only the room creator can restart a stage.
- If the guest disconnects, the room creator keeps playing alone.

How it works: the room creator's browser runs the whole game (host). The guest moves its own hero locally and sends inputs; the host sends back the world about 20 times a second (`src/net/`).
Connections are peer-to-peer over WebRTC (PeerJS). The free PeerJS cloud server is only used to find each other, so no server of your own is needed and it works on GitHub Pages.
Mobile data and some Wi-Fi networks block direct connections. Then the game data goes through a TURN relay (a free Metered account, over TCP/TLS). The credentials link is `METERED_URL` in `src/net/turn.ts`; leave it empty to allow direct connections only.
To test the relay locally, open the dev server with `?relay=1`. This forces every connection through it.

## Project structure

```
src/
  main.ts                 entry: creates the Phaser game, audio unlock
  game/                   config.ts (Phaser config), constants.ts
  scenes/                 Boot, Menu, Lobby, Intro, Game, HUD, Pause, Settings, Upgrade, GameOver, Ending
  net/                    online co-op: Net (PeerJS), Coop (session + scene flow), Mirror (world sync)
  entities/               Player, Enemy, DemonQueen, Projectile
  weapons/WeaponSystem.ts melee arcs, bullet deflection, ranged patterns, crits
  systems/                DungeonGenerator, EnemyAI, ProgressionSystem (save data), Fx, Settings, InputState
  ui/                     DialogueBox, VirtualJoystick, widgets (buttons/panels)
  data/                   weapons, enemies, stages, perks, story, roomTemplates
  art/                    PixelArt helpers, sprites, tiles, backgrounds (procedural textures)
  audio/                  AudioEngine (WebAudio synth + sequencer), music (chiptune tracks)
  utils/                  math, rng, helpers
```

To replace generated art with real PNGs, load images in `BootScene` using the same texture keys (for example `hero_idle0`, `queen_idle0`, `tiles_0`). Nothing else needs to change.

## Secret owner cheat
Open the game once with `?cheat=gato` added to the URL. That browser then remembers it.
In game, press **K** (or long-press the minimap on a phone) to defeat every monster in the room instantly.
`?cheat=off` turns it off. On other devices the key does nothing.

## Save data

Saved in `localStorage`: settings, the stage checkpoint (Continue / Retry Stage), the boss checkpoint (Retry Boss Fight), the co-op checkpoint (in the room creator's browser) and achievements.
To reset, clear the site data in the browser.
