import Peer, { DataConnection } from 'peerjs';
import { iceServers, FORCE_RELAY } from './turn';

/**
 * Thin wrapper over PeerJS (WebRTC data channel) for 2-player online co-op.
 * The free PeerJS cloud broker is only used to find each other; game data then flows peer-to-peer,
 * or through a TURN relay when the networks don't allow a direct connection (see turn.ts).
 * The host runs the real game; the guest sends its inputs and draws what the host sends back.
 */
export type Role = 'host' | 'guest';
type Handler = (data: any) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

const PREFIX = 'thwni-coop-';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
export const NET_VERSION = 1;

function randomCode(n = 5) {
  let s = '';
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return s;
}

export const Net = {
  role: null as Role | null,
  code: '',
  peer: null as Peer | null,
  conn: null as DataConnection | null,
  handlers: new Map<string, Set<Handler>>(),
  /** Called once when the connection to the partner is lost (not when we leave on purpose). */
  onLost: null as (() => void) | null,
  sentBytes: 0,

  get connected() { return !!this.conn?.open; },
  get isHost() { return this.role === 'host'; },
  get isGuest() { return this.role === 'guest'; },

  /** Create a room. Resolves with the room code; `onJoin` fires when the partner connects. */
  async host(onJoin: () => void): Promise<string> {
    this.leave();
    this.role = 'host';
    const config: RTCConfiguration = { iceServers: await iceServers(), iceTransportPolicy: FORCE_RELAY ? 'relay' : 'all' };
    return new Promise((resolve, reject) => {
      let tries = 0;
      const attempt = () => {
        const code = randomCode();
        const peer = new Peer(PREFIX + code, { debug: 0, config });
        this.peer = peer;
        peer.on('open', () => { this.code = code; resolve(code); });
        peer.on('connection', (c) => {
          if (this.conn?.open) { c.on('open', () => c.close()); return; } // room is full
          this.bind(c);
          c.on('open', () => onJoin());
        });
        peer.on('error', (err: { type?: string }) => {
          if (err.type === 'unavailable-id' && tries++ < 5) { peer.destroy(); attempt(); return; }
          if (!this.code) reject(err);
        });
        peer.on('disconnected', () => { if (!peer.destroyed) peer.reconnect(); });
      };
      attempt();
    });
  },

  /** Join a room by code. Resolves once the data channel is open. */
  async join(code: string): Promise<void> {
    this.leave();
    this.role = 'guest';
    code = code.trim().toUpperCase();
    const config: RTCConfiguration = { iceServers: await iceServers(), iceTransportPolicy: FORCE_RELAY ? 'relay' : 'all' };
    return new Promise((resolve, reject) => {
      const peer = new Peer({ debug: 0, config });
      this.peer = peer;
      // going through a relay can take a while on mobile data
      const timer = setTimeout(() => reject(new Error('timeout')), 25000);
      peer.on('open', () => {
        const c = peer.connect(PREFIX + code, { reliable: true, serialization: 'json' });
        this.bind(c);
        c.on('open', () => { clearTimeout(timer); this.code = code; resolve(); });
      });
      peer.on('error', (err: { type?: string }) => { clearTimeout(timer); reject(err); });
    });
  },

  bind(c: DataConnection) {
    this.conn = c;
    const lost = () => {
      if (this.conn !== c) return;
      this.conn = null;
      const cb = this.onLost;
      if (cb) cb();
    };
    c.on('data', (raw) => {
      const msg = raw as { t: string; d: unknown };
      if (!msg || typeof msg.t !== 'string') return;
      if (msg.t === 'bye') { lost(); return; }
      this.handlers.get(msg.t)?.forEach((h) => h(msg.d));
    });
    c.on('close', lost);
    c.on('error', lost);
  },

  /** Say goodbye when the tab closes, so the partner knows at once (a dropped connection is noticed later). */
  installUnload() {
    window.addEventListener('pagehide', () => this.send('bye'));
  },

  send(t: string, d?: unknown) {
    const c = this.conn;
    if (!c?.open) return;
    try { c.send({ t, d }); } catch { /* channel closing */ }
  },

  on(t: string, h: Handler) {
    if (!this.handlers.has(t)) this.handlers.set(t, new Set());
    this.handlers.get(t)!.add(h);
    return () => this.off(t, h);
  },

  off(t: string, h: Handler) { this.handlers.get(t)?.delete(h); },

  /** Close everything (intentional: does not fire onLost). */
  leave() {
    this.send('bye');
    const c = this.conn;
    this.conn = null;
    try { c?.close(); } catch { /* ignore */ }
    try { this.peer?.destroy(); } catch { /* ignore */ }
    this.peer = null;
    this.role = null;
    this.code = '';
  },
};
