/**
 * Relay (TURN) servers for online co-op.
 *
 * Two devices first try to connect directly. Mobile data (AIS / True / dtac) and some Wi-Fi block that,
 * so the game data then goes through a relay server instead. The relay PeerJS used to provide is gone,
 * so this uses a free Metered account (https://www.metered.ca/tools/openrelay/).
 *
 * METERED_URL: the "credentials" link from the Metered dashboard, for example
 *   https://your-app.metered.live/api/v1/turn/credentials?apiKey=xxxxxxxx
 * The key is meant to be used from web pages; anyone who opens the game can see it.
 * Leave it empty to connect directly only.
 */
export const METERED_URL = 'https://kato.metered.live/api/v1/turn/credentials?apiKey=3f8be5dacf5c0a268b1ec93a43856515e9d3';

const STUN: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

let cache: { servers: RTCIceServer[]; at: number } | null = null;

/** Dev testing only: ?relay=1 forces every connection through the relay (simulates mobile data). */
export const FORCE_RELAY = import.meta.env.DEV && new URLSearchParams(location.search).has('relay');

/** STUN plus fresh TURN credentials (cached for 30 minutes). Never fails: falls back to STUN only. */
export async function iceServers(): Promise<RTCIceServer[]> {
  if (!METERED_URL) return STUN;
  if (cache && Date.now() - cache.at < 30 * 60 * 1000) return cache.servers;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(METERED_URL, { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`TURN credentials: HTTP ${res.status}`);
    // relay over TCP/TLS only: in testing, UDP relaying stalled on some networks while TCP stayed steady,
    // and port 443 gets through almost any firewall. Direct connections are still tried first.
    const turn = ((await res.json()) as RTCIceServer[]).filter((x) => x.username && String(x.urls).includes('transport=tcp'));
    cache = { servers: [...STUN, ...turn], at: Date.now() };
    return cache.servers;
  } catch (e) {
    console.warn('TURN relay unavailable, direct connection only', e);
    return STUN;
  }
}
