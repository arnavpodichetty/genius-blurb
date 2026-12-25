// geniusBlurb.js - Spicetify Extension
// Shows Genius song descriptions/meanings in Spotify

// Wrapped in its own scope: Spicetify loads every extension into the same global scope,
// so top-level names here could otherwise collide with another extension's.
(function geniusBlurb() {

const TOKEN_KEY = "geniusBlurb:token";
const CACHE_KEY = "geniusBlurb:cache";
const CACHE_VERSION = 6;

const RELATIONSHIP_LABELS = {
  samples: "Samples",
  sampled_in: "Sampled In",
  interpolates: "Interpolates",
  interpolated_by: "Interpolated By",
  cover_of: "Cover Of",
  covered_by: "Covered By",
  remix_of: "Remix Of",
  remixed_by: "Remixed By",
};

// Live line-sync state (not cached — tied to current playback)
let currentSongData = null;
let lastLineIndex = -1;
let lineSyncInterval = null;

// ── Genius API token (stored locally via Spicetify, never in source) ───────────
function getToken() {
  return Spicetify.LocalStorage.get(TOKEN_KEY) || "";
}

function clearToken() {
  Spicetify.LocalStorage.remove?.(TOKEN_KEY);
  // Older Spicetify builds have no remove() — blank it out so getToken() is falsy.
  if (getToken()) Spicetify.LocalStorage.set(TOKEN_KEY, "");
}

function promptForToken(onSaved) {
  const hasToken = !!getToken();
  const wrapper = document.createElement("div");
  wrapper.className = "gb-token";
  wrapper.innerHTML = `
    <div class="gb-token-copy">
      <p class="gb-token-lead">Paste your Genius API access token below.</p>
      <p class="gb-token-text">
        Get a free one at <a href="https://genius.com/api-clients" target="_blank">genius.com/api-clients</a>.
        It's stored only on your computer and only sent to Genius.
      </p>
    </div>
    <div class="gb-token-field">
      <input id="genius-token-input" class="gb-input" type="password" spellcheck="false" autocomplete="off"
        placeholder="${hasToken ? "Enter a new token" : "Genius access token"}" />
      ${hasToken ? `<p class="gb-token-hint">A token is already saved. Entering a new one replaces it.</p>` : ""}
    </div>
    <div class="gb-token-actions">
      ${hasToken ? `<button id="genius-token-clear" class="gb-act danger">Remove saved token</button>` : ""}
      <button id="genius-token-save" class="gb-act primary">${hasToken ? "Replace token" : "Save"}</button>
    </div>
  `;
  Spicetify.PopupModal.display({ title: "Genius API token", content: wrapper });

  const input = wrapper.querySelector("#genius-token-input");
  const save = () => {
    const val = input.value.trim();
    if (!val) return;
    Spicetify.LocalStorage.set(TOKEN_KEY, val);
    Spicetify.PopupModal.hide();
    onSaved?.();
  };

  wrapper.querySelector("#genius-token-save").addEventListener("click", save);
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
  input.focus();

  wrapper.querySelector("#genius-token-clear")?.addEventListener("click", () => {
    clearToken();
    Spicetify.PopupModal.hide();
    Spicetify.showNotification?.("Genius token removed");
    onSaved?.();
  });
}

// ── Genius API ────────────────────────────────────────────────────────────────
async function geniusFetch(url) {
  const token = getToken();
  if (!token) throw new Error("NO_TOKEN");
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}access_token=${encodeURIComponent(token)}`);
  // 401/403 = the saved token is wrong, expired, or revoked.
  if (res.status === 401 || res.status === 403) throw new Error("BAD_TOKEN");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Spotify titles carry version info Genius doesn't use ("- 2005 Remaster",
// "- From \"Avengers: Doomsday\"", "(feat. X)"), which throws the search off.
function cleanTitle(title) {
  return title
    .replace(/\s+-\s+.*$/, "")
    .replace(/\s*[([][^)\]]*\b(feat|ft|with|from|remaster(ed)?|live|edit|mono|stereo|bonus|demo|deluxe|anniversary)\b[^)\]]*[)\]]/gi, "")
    .trim() || title;
}

function looseKey(s) {
  return String(s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/&/g, "and").replace(/^the\s+/, "").replace(/[^\p{L}\p{N}]+/gu, "");
}

function titleWords(s) {
  return new Set(cleanTitle(String(s || "")).normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    // \p{M} keeps marks inside words, so a decomposed "ド" doesn't split "アイドル" apart.
    .toLowerCase().replace(/&/g, " and ").split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean));
}

function titleScore(a, b) {
  const wa = titleWords(a);
  const wb = titleWords(b);
  if (!wa.size || !wb.size) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.max(wa.size, wb.size);
}

// One of the Spotify artists has to be credited on the Genius page.
function artistMatches(result, artists) {
  const credited = [
    result.primary_artist?.name,
    ...(result.primary_artists || []).map((a) => a.name),
    ...(result.featured_artists || []).map((a) => a.name),
  ].map(looseKey).filter(Boolean);
  const names = looseKey(result.artist_names);
  return artists.some((a) => {
    const k = looseKey(a);
    return k && (credited.includes(k) || (k.length >= 3 && names.includes(k)));
  });
}

// Version words in the extra part of a title: "Song (Demo)", "Song - Live; Acoustic".
const VERSION_WORDS = ["live", "demo", "acoustic", "remix", "mix", "edit", "instrumental", "unplugged", "session", "rehearsal", "orchestral", "piano", "a cappella", "sped up", "slowed"];

function versionMarks(title) {
  const t = String(title || "").toLowerCase();
  const extra = [...t.matchAll(/[([]([^)\]]*)[)\]]/g)].map((m) => m[1]).join(" ") + " " + (t.match(/\s-\s(.*)$/)?.[1] || "");
  return new Set(VERSION_WORDS.filter((w) => new RegExp(`\\b${w}\\b`).test(extra)));
}

// Cleaned titles tie between "Song" and "Song (Demo)"; prefer the page whose
// version words match the track being played (none = the original).
function versionFit(spotifyTitle, geniusTitle) {
  const want = versionMarks(spotifyTitle);
  const have = versionMarks(geniusTitle);
  let fit = 0;
  for (const w of have) fit += want.has(w) ? 1 : -1;
  return fit;
}

// Every plausible result for the track, best first.
function rankHits(hits, title, artists, rawTitle = title) {
  const ranked = [];
  for (const { result } of hits || []) {
    if (!result) continue;
    // Translation and romanization pages ("Genius English Translations", "Genius Türkçe Çeviriler"…)
    if (/^genius\b/i.test(result.primary_artist?.name || "")) continue;
    if (!artistMatches(result, artists)) continue;
    const base = titleScore(title, result.title);
    if (base < 0.5) continue;
    ranked.push({ result, score: base + 0.25 * versionFit(rawTitle, result.title) });
  }
  return ranked.sort((a, b) => b.score - a.score).map((r) => r.result);
}

async function searchGenius(title, artists) {
  const clean = cleanTitle(title);
  const queries = [`${clean} ${artists[0] || ""}`.trim(), clean];
  const found = [];
  for (const q of [...new Set(queries)]) {
    let data;
    try {
      data = await geniusFetch(`https://api.genius.com/search?per_page=20&q=${encodeURIComponent(q)}`);
    } catch (e) {
      // The second search is only a fallback: keep what the first one found if it fails.
      if (!found.length || e.message === "NO_TOKEN" || e.message === "BAD_TOKEN") throw e;
      break;
    }
    for (const r of rankHits(data?.response?.hits, clean, artists, title)) {
      if (!found.some((f) => f.id === r.id)) found.push(r);
    }
    // Stop once there's a plain (non-live/demo) page; otherwise the wider search may find the original.
    if (found.some((r) => !versionMarks(r.title).size)) break;
  }
  return found;
}

// Live and demo pages all look alike by title ("Uprising (Live)" could be any concert), so
// only use one when its Genius album is the release being played and it has a description;
// otherwise prefer the original song. If Genius only has version pages, the best one still beats nothing.
async function chooseSong(candidates, releaseName) {
  const details = new Map();
  const load = async (c) => {
    if (!details.has(c.id)) details.set(c.id, await getSongDetails(c.id));
    return details.get(c.id);
  };
  let checked = 0;
  for (const c of candidates) {
    if (!versionMarks(c.title).size) return load(c);
    if (checked++ >= 3 || !releaseName) continue;
    const song = await load(c);
    // An empty live/demo page is less useful than the original with its description.
    const desc = song?.description?.plain?.trim();
    if (song?.album?.name && sameRelease(song.album.name, releaseName) && desc && desc !== "?") return song;
  }
  return candidates.length ? load(candidates[0]) : null;
}

async function getSongDetails(songId) {
  const data = await geniusFetch(`https://api.genius.com/songs/${songId}?text_format=plain`);
  return data?.response?.song;
}

// Per-line annotations ("referents") — first page (50) covers the vast
// majority of songs; deeply-annotated tracks may be missing later ones.
async function fetchReferents(songId) {
  try {
    const data = await geniusFetch(
      `https://api.genius.com/referents?song_id=${songId}&text_format=plain&per_page=50`
    );
    const referents = data?.response?.referents || [];
    return referents
      .map((r) => {
        const annotation = r.annotations?.[0]?.body?.plain?.trim();
        const fragment = r.fragment?.trim();
        if (!annotation || !fragment) return null;
        return { fragment, words: normalizeWords(fragment), annotation };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// ── Spotify synced lyrics (internal endpoint, exposed via CosmosAsync) ─────────
async function fetchLyrics(spotifyTrackId) {
  if (!spotifyTrackId || !Spicetify?.CosmosAsync) return null;
  try {
    const data = await Spicetify.CosmosAsync.get(
      `https://spclient.wg.spotify.com/color-lyrics/v2/track/${spotifyTrackId}?format=json&vocalRemoval=false&market=from_token`
    );
    const lines = data?.lyrics?.lines;
    if (data?.lyrics?.syncType !== "LINE_SYNCED" || !lines?.length) return null;
    return lines.map((l, i) => ({
      startMs: Number(l.startTimeMs),
      // null = runs to the end of the song (stored as null because JSON can't hold Infinity)
      endMs: lines[i + 1] ? Number(lines[i + 1].startTimeMs) : null,
      text: l.words || "",
    }));
  } catch {
    return null;
  }
}

// ── Release type (album / single / EP) from Spotify ─────────────────────────────
const RELEASE_LABELS = { ALBUM: "Album", SINGLE: "Single", EP: "EP", COMPILATION: "Compilation" };

async function fetchReleaseInfo(albumUri) {
  if (!albumUri?.startsWith("spotify:album:")) return null; // local files, podcasts
  try {
    const def = Spicetify.GraphQL?.Definitions?.getAlbum;
    if (def && Spicetify.GraphQL.Request) {
      const res = await Spicetify.GraphQL.Request(def, {
        uri: albumUri,
        locale: Spicetify.Locale?.getLocale?.() || "",
        offset: 0,
        limit: 1,
      });
      const album = res?.data?.albumUnion;
      if (album?.type) return { name: album.name || "", type: String(album.type).toUpperCase() };
    }
  } catch {}
  try {
    const id = albumUri.split(":")[2];
    const album = await Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/albums/${id}`);
    if (album?.album_type) return { name: album.name || "", type: String(album.album_type).toUpperCase() };
  } catch {}
  return null;
}

// The release a song belongs to: the album or EP it's on, even if it came out as a single
// first; "Single" only if it never went on one. Compilations don't count.
//  1. Played from an album/EP on Spotify: that's it.
//  2. Otherwise Genius's album for the song, if it's the artist's own (not a compilation)
//     and not just the single itself (Genius often calls EPs albums, so that's the default).
//  3. Otherwise it's a single.
function releaseFact(release, geniusAlbum, artists, trackTitle) {
  if (release && (release.type === "ALBUM" || release.type === "EP") && release.name) {
    return { label: RELEASE_LABELS[release.type], name: release.name };
  }
  const gName = geniusAlbum?.name?.replace(EDITION_SUFFIX, "").trim();
  const singleName = release?.type === "SINGLE" ? release.name : "";
  const own = gName && !["compilation", "single"].includes(geniusAlbum.album_type) && albumByArtist(geniusAlbum, artists);
  const gLabel = geniusAlbum?.album_type === "ep" ? "EP" : "Album";
  const isTheSingle = gName && ((singleName && sameRelease(gName, singleName)) || sameRelease(gName, trackTitle));
  if (own && !isTheSingle) return { label: gLabel, name: gName };
  if (release) return { label: "Single", name: singleName || trackTitle };
  // No Spotify info (local file, lookup failed): Genius's album unless it's a compilation.
  return own ? { label: gLabel, name: gName } : null;
}

// "dont smile at me (Japanese Import)" → "dont smile at me"
const EDITION_SUFFIX = /\s*[([][^)\]]*\b(import|edition|deluxe|expanded|bonus)\b[^)\]]*[)\]]\s*$/i;

function albumByArtist(album, artists) {
  const names = [album.artist?.name, ...(album.primary_artists || []).map((a) => a.name)].map(looseKey).join("|");
  return artists.some((a) => {
    const k = looseKey(a);
    return k.length >= 2 && names.includes(k);
  });
}

// Genius and Spotify can name a release differently ("Hyper Music/Feeling Good" vs
// "Feeling Good / Hyper Music"), so compare the words.
function releaseWords(name) {
  return new Set(name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

function sameRelease(a, b) {
  const wa = releaseWords(a);
  const wb = releaseWords(b);
  if (!wa.size || !wb.size) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.max(wa.size, wb.size) >= 0.8;
}

// ── Line ↔ annotation matching ──────────────────────────────────────────────────
function normalizeWords(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .split(/\s+/)
    .filter(Boolean);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// Genius fragments don't line up 1:1 with Spotify's lyric lines (they can span
// partial lines or multiple lines), so match by word overlap rather than exact text.
function findLineAnnotation(lineText, referents) {
  if (!lineText || !referents?.length) return null;
  const lineWords = new Set(normalizeWords(lineText));
  if (lineWords.size === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const ref of referents) {
    if (!ref.words?.length) continue;
    let overlap = 0;
    for (const w of ref.words) if (lineWords.has(w)) overlap++;
    const score = overlap / Math.max(ref.words.length, lineWords.size);
    if (score > bestScore) {
      bestScore = score;
      best = ref;
    }
  }
  return bestScore >= 0.5 ? best : null;
}

// ── Cache helpers ─────────────────────────────────────────────────────────────
const CACHE_LIMIT = 50;
let cacheMem = null; // parsed once, then kept in memory

function loadCache() {
  if (!cacheMem) {
    try { cacheMem = JSON.parse(Spicetify.LocalStorage.get(CACHE_KEY) || "{}") || {}; }
    catch { cacheMem = {}; }
  }
  return cacheMem;
}

function getCached(trackId) {
  const hit = loadCache()[trackId];
  // Entries saved by an older version (no release label, looser song matching) are refetched.
  return hit && hit.v === CACHE_VERSION ? hit : null;
}

function setCache(trackId, data) {
  const cache = loadCache();
  cache[trackId] = data;
  const keys = Object.keys(cache); // insertion order, oldest first
  while (keys.length > CACHE_LIMIT) delete cache[keys.shift()];
  // Entries hold lyrics + annotations, so storage can fill up: drop the oldest until the write fits.
  for (;;) {
    try {
      Spicetify.LocalStorage.set(CACHE_KEY, JSON.stringify(cache));
      return;
    } catch {
      if (keys.length <= 1) return;
      delete cache[keys.shift()];
    }
  }
}

// ── Fetch current song data ───────────────────────────────────────────────────
// A song change both renders the panel and prefetches; share one request per track.
const inflight = new Map();

// Only music gets looked up: podcast episodes, audiobook chapters and ads are skipped.
function isSong(meta) {
  const uri = meta?.uri || "";
  if (meta?.type === "episode") return false;
  return uri.startsWith("spotify:track:") || uri.startsWith("spotify:local:");
}

async function fetchGeniusData() {
  const meta = Spicetify.Player.data?.item;
  if (!isSong(meta)) return null;

  const trackId = meta.uri;
  const cached = getCached(trackId);
  if (cached) return cached;

  if (!inflight.has(trackId)) {
    inflight.set(trackId, loadGeniusData(meta).finally(() => inflight.delete(trackId)));
  }
  return inflight.get(trackId);
}

async function loadGeniusData(meta) {
  const title = meta.name;
  const trackId = meta.uri;

  const [candidates, lyrics, release] = await Promise.all([
    searchGenius(title, (meta.artists || []).map((a) => a.name).filter(Boolean)),
    fetchLyrics(trackId.split(":")[2]),
    fetchReleaseInfo(meta.album?.uri),
  ]);
  const song = await chooseSong(candidates, release?.name || meta.album?.name);
  if (!song) return null;

  // Only worth fetching per-line annotations if we have timestamps to sync them to.
  const referents = lyrics ? await fetchReferents(song.id) : [];

  const desc = song.description?.plain?.trim();
  const { label: albumLabel = "Album", name: album = null } =
    releaseFact(release, song.album, (meta.artists || []).map((a) => a.name), cleanTitle(title)) || {};
  const payload = {
    v: CACHE_VERSION,
    title: song.title,
    artist: song.primary_artist?.name,
    description: (!desc || desc === "?") ? null : desc,
    url: song.url,
    thumbnail: song.song_art_image_thumbnail_url,
    album,
    albumLabel,
    releaseDate: song.release_date || null,
    producers: (song.producer_artists || []).map((a) => a.name).filter(Boolean),
    writers: (song.writer_artists || []).map((a) => a.name).filter(Boolean),
    media: (song.media || [])
      .filter((m) => m.url)
      .map((m) => ({ provider: m.provider, url: m.url })),
    relationships: (song.song_relationships || [])
      .filter((r) => r.songs?.length && RELATIONSHIP_LABELS[r.relationship_type])
      .map((r) => ({
        type: r.relationship_type,
        songs: r.songs.map((s) => ({
          title: s.title,
          artist: s.primary_artist?.name || "",
          url: s.url,
        })),
      })),
    lyrics,
    referents,
  };

  setCache(trackId, payload);
  return payload;
}

// ── Panel size (user-resizable, remembered between sessions) ────────────────────
const SIZE_KEY = "geniusBlurb:size";
const MIN_W = 300;
const MIN_H = 280;
const DEFAULT_W = 360;
const DEFAULT_H = 500;
// The panel is pinned bottom-right; these keep it clear of the playback bar and the window edge.
const PANEL_RIGHT = 20;
const PANEL_BOTTOM = 90;
const PANEL_TOP_GAP = 16;

function loadSize() {
  try {
    const s = JSON.parse(Spicetify.LocalStorage.get(SIZE_KEY) || "null");
    if (s && Number.isFinite(s.w) && Number.isFinite(s.h)) return s;
  } catch {}
  return { w: DEFAULT_W, h: DEFAULT_H };
}

function saveSize(w, h) {
  try { Spicetify.LocalStorage.set(SIZE_KEY, JSON.stringify({ w: Math.round(w), h: Math.round(h) })); } catch {}
}

// Clamp to the min size and to what fits in the window (the min wins on tiny windows).
function clampSize(w, h) {
  const maxW = Math.max(MIN_W, window.innerWidth - PANEL_RIGHT - 16);
  const maxH = Math.max(MIN_H, window.innerHeight - PANEL_BOTTOM - PANEL_TOP_GAP);
  return {
    w: Math.min(Math.max(w, MIN_W), maxW),
    h: Math.min(Math.max(h, MIN_H), maxH),
  };
}

// ── Small helpers ───────────────────────────────────────────────────────────────
function imageUrl(src) {
  if (!src) return null;
  if (src.startsWith("spotify:image:")) return `https://i.scdn.co/image/${src.slice(14)}`;
  return /^https?:\/\//.test(src) ? src : null;
}

function spotifyArt(meta) {
  return imageUrl(
    meta?.images?.[0]?.url ||
    meta?.metadata?.image_xlarge_url ||
    meta?.metadata?.image_large_url ||
    meta?.metadata?.image_url
  );
}

// Only allow normal web links from Genius data (no javascript: or other schemes).
function safeUrl(url) {
  return /^https?:\/\//i.test(String(url || "")) ? url : "#";
}

// Plain text from Genius → safe HTML with line breaks preserved.
function textToHtml(text) {
  return escapeHtml(text).replace(/\n/g, "<br>");
}

// Official Genius logo (512×512 transparent PNG); only its alpha is used, so it can be recoloured.
const GENIUS_LOGO_PNG = "data:image/png;base64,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";
const GENIUS_LOGO_CROP = { x: 78, y: 78, size: 356 }; // tight square around the mark

// "GENIUS" wordmark (cropped, black-on-transparent; only alpha is used so it can be recoloured).
const GENIUS_WORDMARK_PNG = "data:image/png;base64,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";
const GENIUS_WORDMARK_RATIO = 490 / 68;

const ICONS = {
  share: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M1 5.75A.75.75 0 0 1 1.75 5H4v1.5H2.5v8h11v-8H12V5h2.25a.75.75 0 0 1 .75.75v9.5a.75.75 0 0 1-.75.75H1.75a.75.75 0 0 1-.75-.75v-9.5z"/><path d="M8 9.576a.75.75 0 0 0 .75-.75V2.903l1.454 1.454a.75.75 0 0 0 1.06-1.06L8 .03 4.735 3.296a.75.75 0 0 0 1.06 1.061L7.25 2.903v5.923c0 .414.336.75.75.75z"/></svg>`,
  copy: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5 1.75A.75.75 0 0 1 5.75 1h7.5a.75.75 0 0 1 .75.75v9.5a.75.75 0 0 1-.75.75H11.5v-1.5h1V2.5h-6v1H5V1.75z"/><path d="M2 5.75A.75.75 0 0 1 2.75 5h7.5a.75.75 0 0 1 .75.75v8.5a.75.75 0 0 1-.75.75h-7.5a.75.75 0 0 1-.75-.75v-8.5zm1.5.75v7h6v-7h-6z"/></svg>`,
  save: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M7.25 1h1.5v7.19l2.22-2.22 1.06 1.06L8 11.06 3.97 7.03l1.06-1.06 2.22 2.22V1z"/><path d="M1.5 10v3.5h13V10H16v4.25a.75.75 0 0 1-.75.75H.75a.75.75 0 0 1-.75-.75V10h1.5z"/></svg>`,
  // Genius logo as a mask over currentColor, so it greys out / highlights like Spotify's own playbar icons.
  genius: `<svg class="gb-launch-icon" viewBox="${GENIUS_LOGO_CROP.x} ${GENIUS_LOGO_CROP.y} ${GENIUS_LOGO_CROP.size} ${GENIUS_LOGO_CROP.size}" width="16" height="16"><defs><mask id="gb-logo-mask" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512"><image href="${GENIUS_LOGO_PNG}" width="512" height="512"/></mask></defs><rect width="512" height="512" fill="currentColor" mask="url(#gb-logo-mask)"/></svg>`,
  close: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M2.47 2.47a.75.75 0 0 1 1.06 0L8 6.94l4.47-4.47a.75.75 0 1 1 1.06 1.06L9.06 8l4.47 4.47a.75.75 0 1 1-1.06 1.06L8 9.06l-4.47 4.47a.75.75 0 0 1-1.06-1.06L6.94 8 2.47 3.53a.75.75 0 0 1 0-1.06z"/></svg>`,
  key: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M10.5 1a4.5 4.5 0 0 0-4.37 5.57L1.22 11.5a.75.75 0 0 0-.22.53v2.22c0 .41.34.75.75.75h2.5a.75.75 0 0 0 .75-.75V13h1.25a.75.75 0 0 0 .75-.75V11h1.25a.75.75 0 0 0 .53-.22l.85-.85A4.5 4.5 0 1 0 10.5 1zm1.25 4.5a1.25 1.25 0 1 1 0-2.5 1.25 1.25 0 0 1 0 2.5z"/></svg>`,
  external: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.75 3.5a1.25 1.25 0 0 0-1.25 1.25v6.5c0 .69.56 1.25 1.25 1.25h6.5c.69 0 1.25-.56 1.25-1.25V9a.75.75 0 0 1 1.5 0v2.25A2.75 2.75 0 0 1 11.25 14h-6.5A2.75 2.75 0 0 1 2 11.25v-6.5A2.75 2.75 0 0 1 4.75 2H7a.75.75 0 0 1 0 1.5H4.75zM9 2.75A.75.75 0 0 1 9.75 2h3.5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0V4.56L9.28 7.78a.75.75 0 0 1-1.06-1.06l3.22-3.22H9.75A.75.75 0 0 1 9 2.75z"/></svg>`,
  chevron: `<svg viewBox="0 0 16 16" fill="currentColor"><path d="M5.47 3.47a.75.75 0 0 1 1.06 0l4 4a.75.75 0 0 1 0 1.06l-4 4a.75.75 0 0 1-1.06-1.06L8.94 8 5.47 4.53a.75.75 0 0 1 0-1.06z"/></svg>`,
};

// ── Styles ────────────────────────────────────────────────────────────────────
function addStyles() {
  const style = document.createElement("style");
  style.id = "genius-blurb-css";
  style.textContent = `
.gb-panel{--tint:#3a3a3a;--accent:#ffff64;--muted:rgba(255,255,255,.7);--faint:rgba(255,255,255,.45);
  position:fixed;right:${PANEL_RIGHT}px;bottom:${PANEL_BOTTOM}px;width:${DEFAULT_W}px;height:${DEFAULT_H}px;
  min-width:${MIN_W}px;min-height:${MIN_H}px;z-index:9999;display:none;flex-direction:column;
  border-radius:16px;overflow:hidden;isolation:isolate;background:#121212;color:#fff;
  font-family:var(--encore-body-font-stack,inherit);
  box-shadow:0 24px 64px rgba(0,0,0,.6),0 0 0 1px rgba(255,255,255,.07)}
.gb-panel.open{display:flex;animation:gb-pop .2s cubic-bezier(.2,.9,.3,1.2)}
.gb-panel::before{content:"";position:absolute;inset:0;z-index:-2;transition:background .35s;
  background:linear-gradient(165deg,color-mix(in srgb,var(--tint) 58%,#121212) 0%,color-mix(in srgb,var(--tint) 20%,#121212) 50%,#121212 100%)}
.gb-glow{position:absolute;inset:-25%;z-index:-1;background-size:cover;background-position:center;
  filter:blur(80px) saturate(1.4);opacity:.25;pointer-events:none;transition:opacity .35s}
@keyframes gb-pop{from{opacity:0;transform:scale(.96) translateY(8px)}}
@keyframes gb-fade{from{opacity:0}}
@keyframes gb-rot{to{transform:rotate(1turn)}}
@keyframes gb-eq{0%,100%{transform:scaleY(.35)}50%{transform:scaleY(1)}}

/* Spotify disables text selection app-wide; let people select and copy the panel's text */
.gb-meta,.gb-meta *,.gb-scroll,.gb-scroll *{-webkit-user-select:text !important;user-select:text !important;cursor:auto}
.gb-scroll a,.gb-scroll a *{cursor:pointer}
.gb-scroll button,.gb-details summary,.gb-details summary *{-webkit-user-select:none !important;user-select:none !important;cursor:pointer}
.gb-panel ::selection{background:rgba(255,255,100,.35);color:#fff}

/* resize handles — the panel is pinned bottom-right, so it grows up and to the left */
.gb-rs{position:absolute;z-index:5}
.gb-rs-n{top:0;left:14px;right:0;height:6px;cursor:ns-resize}
.gb-rs-w{left:0;top:14px;bottom:0;width:6px;cursor:ew-resize}
.gb-rs-nw{left:0;top:0;width:20px;height:20px;cursor:nwse-resize}
/* grip arc: inset 4px with radius 12px, so it sits concentric with the panel's 16px corner */
.gb-rs-nw::after{content:"";position:absolute;left:4px;top:4px;width:14px;height:14px;box-sizing:border-box;
  border-left:2px solid var(--faint);border-top:2px solid var(--faint);border-top-left-radius:12px;opacity:0;transition:opacity .15s}
/* only show the grip when the cursor is actually on the corner (or dragging it) */
.gb-rs-nw:hover::after,body.gb-rs-cursor-nw .gb-rs-nw::after{opacity:1}
body.gb-resizing{user-select:none}
body.gb-resizing.gb-rs-cursor-n{cursor:ns-resize}
body.gb-resizing.gb-rs-cursor-w{cursor:ew-resize}
body.gb-resizing.gb-rs-cursor-nw{cursor:nwse-resize}

.gb-head{flex:none;display:flex;align-items:flex-start;gap:12px;padding:16px 14px 12px 16px}
.gb-art{flex:none;width:48px;height:48px;border-radius:6px;object-fit:cover;background:rgba(255,255,255,.08);
  box-shadow:0 4px 14px rgba(0,0,0,.4)}
.gb-art:not([src]){display:none}
.gb-meta{flex:1;min-width:0}
.gb-head > .gb-meta{align-self:center}
.gb-kicker{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.gb-title{font-size:16px;font-weight:800;line-height:1.25;overflow-wrap:anywhere;
  display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}
.gb-artist{font-size:13px;font-weight:500;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gb-icon{flex:none;width:32px;height:32px;border-radius:50%;border:0;padding:0;background:rgba(0,0,0,.25);color:#fff;
  cursor:pointer;display:grid;place-items:center;transition:background .12s,transform .08s}
.gb-icon:hover{background:rgba(0,0,0,.45)}
.gb-icon:active{transform:scale(.94)}
.gb-icon svg{width:14px;height:14px}

.gb-scroll{flex:1;min-height:0;overflow-y:auto;padding:4px 6px 16px 16px;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.25) transparent;
  -webkit-mask-image:linear-gradient(to bottom,transparent 0,#000 8px,#000 calc(100% - 16px),transparent 100%);
  mask-image:linear-gradient(to bottom,transparent 0,#000 8px,#000 calc(100% - 16px),transparent 100%)}
.gb-scroll::-webkit-scrollbar{width:6px}
.gb-scroll::-webkit-scrollbar-thumb{background:rgba(255,255,255,.25);border-radius:3px}

.gb-label{display:none;align-items:center;gap:10px;margin:18px 0 8px;font-size:11px;font-weight:700;letter-spacing:.08em;
  text-transform:uppercase;color:var(--faint)}
.gb-label::after{content:"";flex:1;height:1px;background:rgba(255,255,255,.12)}
.gb-label.first{margin-top:6px}

.gb-line{display:none;margin:6px 0 18px;padding:12px 14px 14px;border-radius:12px;background:rgba(0,0,0,.28);
  box-shadow:inset 3px 0 0 var(--accent);animation:gb-fade .2s}
.gb-line-label{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:11px;font-weight:700;letter-spacing:.08em;
  text-transform:uppercase;color:var(--accent)}
.gb-eq{display:inline-flex;align-items:flex-end;gap:2px;height:10px}
.gb-eq i{width:2px;height:100%;border-radius:1px;background:currentColor;transform-origin:bottom;animation:gb-eq .9s ease-in-out infinite}
.gb-eq i:nth-child(2){animation-delay:-.3s}
.gb-eq i:nth-child(3){animation-delay:-.6s}
.gb-line-text{font-size:17px;font-weight:700;line-height:1.35;color:#fff;margin-bottom:8px}
.gb-line-annotation{font-size:13px;line-height:1.55;color:rgba(255,255,255,.82)}

.gb-body{font-size:14px;line-height:1.6;color:rgba(255,255,255,.88)}
.gb-body p{margin:0}

.gb-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:160px;padding:16px;
  text-align:center;font-size:13px;color:var(--muted)}
.gb-empty b{font-size:15px;color:#fff}
.gb-empty.err b{color:#ff8a8a}
.gb-spin{width:18px;height:18px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;animation:gb-rot .7s linear infinite}

.gb-facts{display:none;grid-template-columns:auto 1fr;align-items:baseline;column-gap:14px;row-gap:6px;font-size:13px;line-height:1.5}
.gb-fact-key{color:var(--faint);white-space:nowrap}
.gb-fact-val{color:#fff;font-weight:500;min-width:0;overflow-wrap:anywhere}
/* one real underline (not a border) so Spotify's own a:hover underline can't stack a second line */
.gb-fact-val a{color:#fff;text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:3px;
  text-decoration-color:rgba(255,255,255,.3);transition:color .12s,text-decoration-color .12s}
.gb-fact-val a:hover{color:var(--accent);text-decoration:underline;text-decoration-color:currentColor}
.gb-sep{margin:0 6px;color:var(--faint)}
.gb-details{grid-column:1/-1;margin-top:6px;border-radius:10px;background:rgba(0,0,0,.2);transition:background .15s}
/* hover lifts the whole box (not a pill inside it) so header and body stay one surface */
.gb-details:has(> summary:hover){background:rgba(0,0,0,.3)}
.gb-details summary{display:flex;align-items:center;gap:8px;padding:9px 12px;cursor:pointer;list-style:none;font-size:13px;font-weight:700;
  border-radius:10px;transition:color .12s}
.gb-details summary::-webkit-details-marker{display:none}
.gb-details summary svg{width:12px;height:12px;flex:none;transition:transform .15s,color .12s;color:var(--muted)}
.gb-details summary:hover svg{color:#fff}
.gb-details.expanded summary svg{transform:rotate(90deg)}
.gb-details summary .gb-count{margin-left:auto;padding:1px 8px;border-radius:999px;background:rgba(255,255,255,.12);
  font-size:11px;font-variant-numeric:tabular-nums}
.gb-details-wrap{overflow:hidden}
.gb-details-body{display:grid;grid-template-columns:auto 1fr;align-items:baseline;column-gap:14px;row-gap:8px;padding:4px 12px 12px}

.gb-foot{flex:none;display:none;padding:10px 16px 14px;justify-content:flex-end}
.gb-act{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:36px;padding:0 16px;border:0;border-radius:999px;
  font:700 13px var(--encore-body-font-stack,sans-serif);cursor:pointer;background:rgba(0,0,0,.3);color:#fff;text-decoration:none;
  white-space:nowrap;transition:background .12s,transform .08s,filter .12s}
.gb-act:hover{background:rgba(0,0,0,.5)}
.gb-act:active{transform:scale(.97)}
.gb-act svg{width:14px;height:14px;flex:none}
.gb-act.primary{background:var(--accent,#ffff64);color:#000}
.gb-act.primary:hover{filter:brightness(1.08);background:var(--accent,#ffff64)}
.gb-act.danger{background:transparent;color:#ff8a8a;box-shadow:inset 0 0 0 1px rgba(255,138,138,.4)}
.gb-act.danger:hover{background:rgba(255,138,138,.1)}
.gb-foot .gb-act{width:100%}

/* playbar launcher — sized and coloured like Spotify's own lyrics/queue icons */
.main-genericButton-button:has(.gb-launch-icon){background:transparent !important;color:rgba(255,255,255,.7);border:0;border-radius:50%;
  width:32px;height:32px;display:inline-grid;place-items:center;padding:0;cursor:pointer;transition:color .1s,transform .1s}
.main-genericButton-button > span:has(> .gb-launch-icon){display:flex}
.main-genericButton-button:has(.gb-launch-icon):hover{color:#fff;transform:scale(1.04)}
.main-genericButton-button.main-genericButton-buttonActive:has(.gb-launch-icon),
.main-genericButton-button[aria-pressed="true"]:has(.gb-launch-icon){color:var(--spice-button-active,#1ed760)}

.gb-toggle{position:fixed;right:${PANEL_RIGHT}px;bottom:${PANEL_BOTTOM}px;z-index:9998;display:inline-flex;align-items:center;gap:8px;
  height:36px;padding:0 16px 0 10px;border:0;border-radius:999px;background:var(--spice-text,#fff);color:var(--spice-main,#000);
  font:700 13px var(--encore-body-font-stack,inherit);cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.35);transition:transform .12s}
.gb-toggle:hover{transform:scale(1.04)}
.gb-toggle:active{transform:scale(.97)}
.gb-toggle svg{width:16px;height:16px;flex:none}
.gb-toggle.hidden{display:none}

/* share sheet — same layout language as Lyric Share */
.gb-share-overlay{position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;
  font-family:var(--encore-body-font-stack,inherit);color:#fff;animation:gb-fade .16s ease-out}
.gb-share{--tint:#333;--muted:rgba(255,255,255,.7);--faint:rgba(255,255,255,.45);--accent:#ffff64;position:relative;
  width:min(1040px,94vw);height:min(720px,90vh);border-radius:16px;overflow:hidden;isolation:isolate;
  display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.05fr);grid-template-rows:auto minmax(0,1fr);
  background:#121212;box-shadow:0 30px 80px rgba(0,0,0,.65),0 0 0 1px rgba(255,255,255,.06);animation:gb-pop .2s cubic-bezier(.2,.9,.3,1.2)}
.gb-share::before{content:"";position:absolute;inset:0;z-index:-2;transition:background .35s;
  background:linear-gradient(160deg,color-mix(in srgb,var(--tint) 62%,#121212) 0%,color-mix(in srgb,var(--tint) 22%,#121212) 55%,#121212 100%)}
.gb-share-head{grid-column:1/3;display:flex;align-items:center;gap:14px;padding:18px 20px 14px 22px}
.gb-share-head img{width:48px;height:48px;border-radius:6px;object-fit:cover;box-shadow:0 4px 14px rgba(0,0,0,.4)}
.gb-share-head .gb-meta{flex:1;min-width:0}
.gb-share-title{font-size:18px;font-weight:800;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.gb-share-title span{font-weight:500;color:var(--muted)}
.gb-share-x{width:36px;height:36px}
.gb-share-left{display:flex;flex-direction:column;min-height:0;padding:0 8px 20px 22px;gap:10px}
.gb-share-hint{font-size:13px;color:var(--muted);padding:4px 0 2px}
.gb-share-list{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.25) transparent;
  display:flex;flex-direction:column;gap:4px;padding-right:6px}
.gb-share-list .gb-label{margin:14px 0 6px;padding:0 12px}
.gb-opt{position:relative;flex:none;display:flex;flex-direction:column;gap:4px;width:100%;text-align:left;border:0;background:none;
  color:rgba(255,255,255,.6);padding:10px 44px 10px 12px;border-radius:10px;cursor:pointer;font-family:inherit;transition:color .12s,background .12s}
.gb-opt:hover{background:rgba(255,255,255,.06);color:rgba(255,255,255,.9)}
.gb-opt.sel{background:rgba(255,255,255,.14);color:#fff}
.gb-opt-kicker{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.8}
.gb-opt-quote{font-size:16px;font-weight:700;line-height:1.3;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.gb-opt-body{font-size:13px;line-height:1.45;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;opacity:.85}
.gb-tick{position:absolute;right:12px;top:50%;margin-top:-11px;width:22px;height:22px;box-sizing:border-box;border-radius:50%;
  border:2px solid rgba(255,255,255,.35);display:grid;place-items:center;opacity:0;transition:opacity .12s}
.gb-opt:hover .gb-tick{opacity:1}
.gb-opt.sel .gb-tick{opacity:1;background:#fff;border-color:#fff}
.gb-opt.sel .gb-tick::after{content:"";width:9px;height:5px;border:solid #000;border-width:0 0 2.5px 2.5px;transform:translateY(-1px) rotate(-45deg)}
.gb-switch{display:flex;align-items:center;gap:10px;padding:6px 12px 0;font-size:13px;font-weight:700;cursor:pointer;user-select:none}
.gb-switch[hidden]{display:none}
.gb-switch input{position:absolute;opacity:0;pointer-events:none}
.gb-switch-track{position:relative;flex:none;width:34px;height:20px;border-radius:999px;background:rgba(255,255,255,.25);transition:background .15s}
.gb-switch-track::after{content:"";position:absolute;left:3px;top:3px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform .15s}
.gb-switch input:checked + .gb-switch-track{background:#1ed760}
.gb-switch input:checked + .gb-switch-track::after{transform:translateX(14px)}
.gb-switch input:focus-visible + .gb-switch-track{outline:2px solid #fff;outline-offset:2px}
.gb-seg{display:inline-grid;grid-auto-flow:column;gap:2px;background:rgba(0,0,0,.28);border-radius:999px;padding:3px}
.gb-seg button{border:0;background:none;color:rgba(255,255,255,.75);border-radius:999px;padding:5px 14px;cursor:pointer;
  font:700 12px var(--encore-body-font-stack,sans-serif);transition:background .12s,color .12s}
.gb-seg button:hover{color:#fff}
.gb-seg button.on{background:#fff;color:#000}
.gb-share-right{display:flex;flex-direction:column;min-height:0;padding:0 22px 20px 14px;gap:14px}
.gb-tabs{display:grid;grid-template-columns:repeat(2,1fr);gap:4px;background:rgba(0,0,0,.28);border-radius:12px;padding:4px}
.gb-tabs button{border:0;background:none;color:rgba(255,255,255,.75);border-radius:9px;padding:7px 6px;cursor:pointer;
  font:700 13px var(--encore-body-font-stack,sans-serif);display:flex;flex-direction:column;align-items:center;gap:1px;transition:background .12s,color .12s}
.gb-tabs button small{font-weight:500;font-size:11px;opacity:.7}
.gb-tabs button:hover{color:#fff}
.gb-tabs button.on{background:#fff;color:#000}
.gb-stage{flex:1;min-height:0;position:relative}
.gb-canvas{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
/* drop-shadow follows the card's own rounded (transparent) corners; only the square story image gets CSS rounding */
.gb-stage canvas{max-width:100%;max-height:100%;filter:drop-shadow(0 16px 32px rgba(0,0,0,.45));animation:gb-fade .18s}
.gb-stage canvas.story{border-radius:12px}
.gb-share-opts{display:flex;align-items:center;gap:16px;min-height:40px}
.gb-share-opts .gb-share-actions{margin-left:auto}
.gb-swatches{display:flex;align-items:center;gap:8px}
.gb-sw{position:relative;width:26px;height:26px;border-radius:50%;border:0;cursor:pointer;padding:0;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.2);transition:transform .12s}
.gb-sw:hover{transform:scale(1.12)}
.gb-sw.on{box-shadow:0 0 0 2px #121212,0 0 0 4px #fff}
.gb-sw-custom{background:conic-gradient(#f43,#fd3,#3d6,#3cf,#73f,#f3c,#f43);overflow:hidden}
.gb-sw-custom input{position:absolute;inset:0;opacity:0;cursor:pointer;width:100%;height:100%;border:0;padding:0}
.gb-share-actions{display:flex;align-items:center;gap:8px}
.gb-share-actions .gb-act{height:40px}
.gb-act.icon{width:40px;padding:0}
.gb-act.done{background:#fff !important;color:#000 !important;filter:none}

/* token modal (rendered inside Spicetify.PopupModal) */
.GenericModal:has(.gb-token) .main-trackCreditsModal-container,
.GenericModal:has(.gb-token) .main-embedWidgetGenerator-container{width:min(600px,92vw) !important;max-width:none !important}
.main-trackCreditsModal-mainSection:has(.gb-token){overflow-x:hidden}
.gb-token{display:flex;flex-direction:column;gap:18px;width:100%;box-sizing:border-box}
.gb-token-copy{display:flex;flex-direction:column;gap:4px}
.gb-token-lead{margin:0;font-size:15px;font-weight:700;color:#fff}
.gb-token-text{margin:0;font-size:13px;line-height:1.5;color:rgba(255,255,255,.7);text-wrap:pretty}
.gb-token-field{display:flex;flex-direction:column;gap:8px}
.gb-token-text a{color:#ffff64;text-decoration:none}
.gb-token-text a:hover{text-decoration:underline}
.gb-input{width:100%;box-sizing:border-box;min-width:0;height:40px;padding:0 14px;border-radius:8px;border:0;background:rgba(255,255,255,.08);color:#fff;font-size:13px;
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.12);outline:none;transition:box-shadow .12s}
.gb-input:focus{box-shadow:inset 0 0 0 2px #ffff64}
.gb-token-actions{display:flex;justify-content:flex-end;gap:8px}
.gb-token-hint{margin:0;font-size:11px;color:rgba(255,255,255,.45)}
  `;
  document.head.appendChild(style);
}

// ── UI ────────────────────────────────────────────────────────────────────────
let panelOpen = false;

// Launcher: a native icon in Spotify's playbar (next to lyrics/queue), like Lyric Share.
// Falls back to a floating pill only on Spicetify builds without the Playbar API.
function createLauncher(onToggle) {
  try {
    if (Spicetify.Playbar?.Button) {
      const btn = new Spicetify.Playbar.Button("Genius", ICONS.genius, onToggle, false, false, true);
      return { setOpen: (open) => { btn.active = open; } };
    }
  } catch (err) {
    console.warn("[geniusBlurb] Playbar button unavailable, using floating launcher", err);
  }
  const pill = document.createElement("button");
  pill.id = "genius-toggle-btn";
  pill.className = "gb-toggle";
  pill.innerHTML = `${ICONS.genius}Genius`;
  pill.addEventListener("click", onToggle);
  document.body.appendChild(pill);
  return { setOpen: (open) => pill.classList.toggle("hidden", open) };
}

function buildUI() {
  const panel = document.createElement("div");
  panel.id = "genius-panel";
  panel.className = "gb-panel";
  panel.innerHTML = `
    <div class="gb-glow" id="genius-panel-glow"></div>
    <div class="gb-rs gb-rs-n" data-dir="n"></div>
    <div class="gb-rs gb-rs-w" data-dir="w"></div>
    <div class="gb-rs gb-rs-nw" data-dir="nw" title="Drag to resize · double-click to reset"></div>
    <header class="gb-head">
      <img class="gb-art" id="genius-panel-thumb" alt="" />
      <div class="gb-meta">
        <div class="gb-title" id="genius-panel-title">Nothing playing</div>
        <div class="gb-artist" id="genius-panel-artist"></div>
      </div>
      <button class="gb-icon" id="genius-panel-share" title="Share as image">${ICONS.share}</button>
      <button class="gb-icon" id="genius-panel-settings" title="Genius API token">${ICONS.key}</button>
      <button class="gb-icon" id="genius-panel-close" title="Close">${ICONS.close}</button>
    </header>
    <div class="gb-scroll" id="genius-panel-scroll">
      <section class="gb-line" id="genius-panel-line">
        <div class="gb-line-label"><span class="gb-eq"><i></i><i></i><i></i></span>Now playing</div>
        <div class="gb-line-text" id="genius-panel-line-text"></div>
        <div class="gb-line-annotation" id="genius-panel-line-annotation"></div>
      </section>
      <div class="gb-label first" id="genius-panel-body-label">About this song</div>
      <div class="gb-body" id="genius-panel-body"></div>
      <div class="gb-label" id="genius-panel-facts-label">Song facts</div>
      <div class="gb-facts" id="genius-panel-facts"></div>
    </div>
    <footer class="gb-foot" id="genius-panel-foot">
      <a class="gb-act primary" id="genius-panel-link" target="_blank" href="#">View on Genius ${ICONS.external}</a>
    </footer>
  `;
  document.body.appendChild(panel);

  setupResize(panel);

  setupCopy(panel);

  // Hide the art slot rather than showing a broken-image icon.
  document.getElementById("genius-panel-thumb").addEventListener("error", (e) => e.target.removeAttribute("src"));

  let launcher = null;
  const open = () => {
    panelOpen = true;
    panel.classList.add("open");
    launcher?.setOpen(true);
    renderPanel();
    startLineTicker();
  };
  const close = () => {
    panelOpen = false;
    panel.classList.remove("open");
    launcher?.setOpen(false);
    stopLineTicker();
  };
  launcher = createLauncher(() => (panelOpen ? close() : open()));

  document.getElementById("genius-panel-close").addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panelOpen && !document.querySelector(".GenericModal")) close();
  });
  document.getElementById("genius-panel-share").addEventListener("click", () => openShareSheet());
  document.getElementById("genius-panel-settings").addEventListener("click", () => {
    promptForToken(() => renderPanel());
  });

  // Auto-refresh when song changes and panel is open
  Spicetify.Player.addEventListener("songchange", () => {
    if (panelOpen) renderPanel();
    // Always prefetch in background for instant load next time
    fetchGeniusData().catch(() => {});
  });
}

// Spotify swallows text selection and binds Ctrl/Cmd+C to "copy track link" with listeners that were
// registered before this extension loaded, so stopping events at the panel isn't enough: their handlers
// still run first and cancel the default action. Instead, refuse preventDefault() on the selection and
// copy events that belong to the panel's text, let the browser select/copy natively, and re-assert the
// clipboard afterwards in case Spotify's own (async) track-link copy lands late.
const SELECTABLE = "#genius-panel .gb-meta, #genius-panel .gb-scroll";
const NOT_SELECTABLE = "button, summary, .gb-rs";

function inPanelText(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return !!el?.closest?.(SELECTABLE) && !el.closest(NOT_SELECTABLE);
}

function selectedPanelText() {
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return "";
  return inPanelText(sel.getRangeAt(0).commonAncestorContainer) ? sel.toString() : "";
}

const isCopyKey = (e) => (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key?.toLowerCase() === "c";

const nativePreventDefault = Event.prototype.preventDefault;
let preventDefaultGuarded = false;
function guardPanelDefaults() {
  if (preventDefaultGuarded) return;
  preventDefaultGuarded = true;
  Event.prototype.preventDefault = function () {
    try {
      const t = this.type;
      if ((t === "mousedown" || t === "pointerdown" || t === "selectstart") && inPanelText(this.target)) return;
      if (t === "keydown" && isCopyKey(this) && selectedPanelText()) return;
    } catch {}
    return nativePreventDefault.call(this);
  };
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    if (Spicetify.Platform?.ClipboardAPI?.copy) { await Spicetify.Platform.ClipboardAPI.copy(text); return true; }
  } catch {}
  return false;
}

function setupCopy(panel) {
  guardPanelDefaults();

  // Dragging selected text/links shouldn't start Spotify's drag-and-drop.
  panel.addEventListener("dragstart", (e) => {
    if (inPanelText(e.target)) nativePreventDefault.call(e);
  });

  let lastToast = 0;
  const confirmCopy = (text) => {
    // Re-assert after Spotify's handlers have had their turn, so the selection is what ends up copied.
    setTimeout(() => copyText(text), 150);
    if (Date.now() - lastToast > 800) {
      lastToast = Date.now();
      Spicetify.showNotification?.("Copied to clipboard");
    }
  };

  // Native copy (Ctrl/Cmd+C now reaches the browser because Spotify can't cancel it).
  document.addEventListener("copy", (e) => {
    const text = selectedPanelText();
    if (!text) return;
    if (e.clipboardData) {
      e.clipboardData.setData("text/plain", text);
      nativePreventDefault.call(e);
    }
    e.stopImmediatePropagation();
    confirmCopy(text);
  }, true);

  // Backstop for builds where the key never produces a copy event.
  window.addEventListener("keydown", (e) => {
    if (!isCopyKey(e)) return;
    const text = selectedPanelText();
    if (!text) return;
    e.stopImmediatePropagation();
    setTimeout(() => confirmCopy(text), 0);
  }, true);

  // Right-click on selected panel text copies it (Spotify has no native context menu here).
  panel.addEventListener("contextmenu", (e) => {
    const text = selectedPanelText();
    if (!text) return;
    nativePreventDefault.call(e);
    e.stopPropagation();
    copyText(text).then((ok) => Spicetify.showNotification?.(ok ? "Copied to clipboard" : "Couldn't copy text", !ok));
  });
}

function setupResize(panel) {
  const apply = (w, h) => {
    const s = clampSize(w, h);
    panel.style.width = `${s.w}px`;
    panel.style.height = `${s.h}px`;
    return s;
  };
  const initial = loadSize();
  apply(initial.w, initial.h);

  let drag = null;
  panel.querySelectorAll(".gb-rs").forEach((handle) => {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const rect = panel.getBoundingClientRect();
      drag = { dir: handle.dataset.dir, x: e.clientX, y: e.clientY, w: rect.width, h: rect.height, id: e.pointerId };
      handle.setPointerCapture(e.pointerId);
      document.body.classList.add("gb-resizing", `gb-rs-cursor-${drag.dir}`);
    });
    handle.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const w = drag.dir.includes("w") ? drag.w + (drag.x - e.clientX) : drag.w;
      const h = drag.dir.includes("n") ? drag.h + (drag.y - e.clientY) : drag.h;
      apply(w, h);
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      document.body.classList.remove("gb-resizing", `gb-rs-cursor-${drag.dir}`);
      drag = null;
      const rect = panel.getBoundingClientRect();
      saveSize(rect.width, rect.height);
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });

  panel.querySelector(".gb-rs-nw").addEventListener("dblclick", () => {
    const s = apply(DEFAULT_W, DEFAULT_H);
    saveSize(s.w, s.h);
  });

  // Keep the panel inside the window when Spotify itself is resized (without overwriting the saved size).
  window.addEventListener("resize", () => {
    const saved = loadSize();
    apply(saved.w, saved.h);
  });
}

// Album-art tint + blurred glow, same treatment as Lyric Share.
async function applyTint(meta) {
  const panel = document.getElementById("genius-panel");
  const glow = document.getElementById("genius-panel-glow");
  if (!panel || !meta) return;
  const art = spotifyArt(meta);
  glow.style.backgroundImage = art ? `url("${art}")` : "none";
  let tint = null;
  try {
    const c = await Spicetify.colorExtractor?.(meta.uri);
    tint = c?.VIBRANT || c?.DARK_VIBRANT || c?.PROMINENT || null;
  } catch {}
  // Song may have changed while we were waiting on the extractor.
  if (Spicetify.Player.data?.item?.uri !== meta.uri) return;
  panel.style.setProperty("--tint", tint || "#3a3a3a");
}

function setHeader(title, artist, art) {
  document.getElementById("genius-panel-title").textContent = title || "";
  document.getElementById("genius-panel-artist").textContent = artist || "";
  const thumb = document.getElementById("genius-panel-thumb");
  if (art) thumb.src = art;
  else thumb.removeAttribute("src");
}

function setBodyState(kind, title, detail) {
  const body = document.getElementById("genius-panel-body");
  const spinner = kind === "loading" ? `<span class="gb-spin"></span>` : "";
  body.innerHTML = `
    <div class="gb-empty ${kind === "error" ? "err" : ""}">
      ${spinner}
      ${title ? `<b>${escapeHtml(title)}</b>` : ""}
      ${detail ? `<span>${escapeHtml(detail)}</span>` : ""}
    </div>`;
}

// ── Render panel content ──────────────────────────────────────────────────────
// Every section that renders fetched data — hidden together so a song change,
// a missing token or an error can never leave the previous song's info on screen.
const DATA_SECTION_IDS = [
  "genius-panel-line",
  "genius-panel-body-label",
  "genius-panel-facts-label",
  "genius-panel-facts",
  "genius-panel-foot",
];

function clearPanelData() {
  currentSongData = null;
  lastLineIndex = -1;
  for (const id of DATA_SECTION_IDS) {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  }
  const facts = document.getElementById("genius-panel-facts");
  if (facts) facts.innerHTML = "";
  const scroll = document.getElementById("genius-panel-scroll");
  if (scroll) scroll.scrollTop = 0;
}

async function renderPanel() {
  clearPanelData();

  const meta = Spicetify.Player.data?.item;
  if (!meta) {
    setHeader("Nothing playing", "", null);
    setBodyState("empty", "Play a song first", "Genius info for the current track will show up here.");
    return;
  }

  const title = meta.name;
  const artist = meta.artists?.[0]?.name || "";
  setHeader(title, artist, spotifyArt(meta));
  applyTint(meta);

  if (!isSong(meta)) {
    setBodyState("empty", "Not a song", "Genius info is only for music, not podcasts or audiobooks.");
    return;
  }

  // No token means nothing on screen is trustworthy — not even cached facts.
  if (!getToken()) {
    showTokenPrompt();
    return;
  }

  // Show cached data instantly if available
  const cached = getCached(meta.uri);
  if (cached) {
    showData(cached);
    return;
  }

  setBodyState("loading", null, "Searching Genius…");

  try {
    const data = await fetchGeniusData();
    // Ignore a slow response for a song that's no longer playing.
    if (Spicetify.Player.data?.item?.uri !== meta.uri) return;
    if (!data) {
      setBodyState("empty", "No Genius page found", "Genius doesn't seem to have this song.");
      return;
    }
    showData(data);
  } catch (err) {
    if (Spicetify.Player.data?.item?.uri !== meta.uri) return; // song changed meanwhile
    if (err?.message === "NO_TOKEN") {
      showTokenPrompt();
      return;
    }
    if (err?.message === "BAD_TOKEN") {
      showTokenPrompt("Genius rejected the saved token. Enter a new one.");
      return;
    }
    setBodyState("error", "Something went wrong", String(err?.message || err));
    console.error("[geniusBlurb]", err);
  }
}

function showTokenPrompt(errorMsg) {
  clearPanelData();
  const body = document.getElementById("genius-panel-body");
  body.innerHTML = `
    <div class="gb-empty ${errorMsg ? "err" : ""}">
      <b>${errorMsg ? "Token rejected" : "Connect to Genius"}</b>
      <span>${errorMsg ? escapeHtml(errorMsg) : "Add a free Genius API token to see song descriptions and annotations."}</span>
      <button class="gb-act primary" id="genius-token-setup-btn">
        ${errorMsg ? "Reset API token" : "Set up API token"}
      </button>
    </div>`;
  document.getElementById("genius-token-setup-btn").addEventListener("click", () => {
    promptForToken(() => renderPanel());
  });
}

function showData(data) {
  currentSongData = data;
  lastLineIndex = -1;
  document.getElementById("genius-panel-line").style.display = "none";

  // Header: Genius' match (so a wrong match is obvious); keep Spotify art, fall back to Genius art.
  const meta = Spicetify.Player.data?.item;
  setHeader(data.title, data.artist, spotifyArt(meta) || data.thumbnail || null);

  // Description
  const body = document.getElementById("genius-panel-body");
  const bodyLabel = document.getElementById("genius-panel-body-label");
  if (data.description) {
    body.innerHTML = `<p>${textToHtml(data.description)}</p>`;
    bodyLabel.style.display = "flex";
  } else {
    bodyLabel.style.display = "none";
    setBodyState("empty", null, "No description for this song on Genius yet.");
  }

  // Facts
  renderFacts(data);

  // Link
  document.getElementById("genius-panel-link").href = safeUrl(data.url);
  document.getElementById("genius-panel-foot").style.display = "flex";
}

const MEDIA_LABELS = { youtube: "YouTube", soundcloud: "SoundCloud", spotify: "Spotify", vevo: "Vevo", audiomack: "Audiomack" };

function mediaLabel(provider) {
  return MEDIA_LABELS[provider] || (provider ? provider[0].toUpperCase() + provider.slice(1) : "Link");
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// Genius gives "YYYY-MM-DD" (sometimes just "YYYY-MM" or "YYYY") → "August 20, 2001" / "August 2001" / "2001".
// Parsed by hand so the date can't shift a day through timezone conversion.
function formatReleaseDate(raw) {
  const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(String(raw).trim());
  if (!m) return raw;
  const [, year, month, day] = m;
  const mon = month ? MONTHS[Number(month) - 1] : null;
  if (!mon) return year;
  return day && Number(day) > 0 ? `${mon} ${Number(day)}, ${year}` : `${mon} ${year}`;
}

function factRow(key, valueHtml) {
  return `<span class="gb-fact-key">${key}</span><span class="gb-fact-val">${valueHtml}</span>`;
}

function renderFacts(data) {
  const label = document.getElementById("genius-panel-facts-label");
  const container = document.getElementById("genius-panel-facts");
  const rows = [];

  if (data.album) rows.push(factRow(data.albumLabel || "Album", escapeHtml(data.album)));
  if (data.releaseDate) rows.push(factRow("Released", escapeHtml(formatReleaseDate(data.releaseDate))));
  if (data.producers?.length) {
    rows.push(factRow(data.producers.length > 1 ? "Producers" : "Producer", escapeHtml(data.producers.join(", "))));
  }
  if (data.writers?.length) {
    rows.push(factRow(data.writers.length > 1 ? "Writers" : "Writer", escapeHtml(data.writers.join(", "))));
  }
  // Skip Spotify — you're already in it. The rest are plain links, like every other fact value.
  const media = (data.media || []).filter((m) => m.provider !== "spotify");
  if (media.length) {
    const links = media
      .map((m) => `<a href="${escapeHtml(safeUrl(m.url))}" target="_blank">${escapeHtml(mediaLabel(m.provider))}</a>`)
      .join(`<span class="gb-sep">·</span>`);
    rows.push(factRow("Also on", links));
  }
  const relRows = (data.relationships || []).map((rel) => {
    const relLabel = RELATIONSHIP_LABELS[rel.type] || rel.type;
    const links = rel.songs
      .map((s) => {
        const name = s.artist ? `${s.title} — ${s.artist}` : s.title;
        return `<a href="${escapeHtml(safeUrl(s.url))}" target="_blank">${escapeHtml(name)}</a>`;
      })
      .join("<br>");
    return factRow(relLabel, links);
  });
  if (relRows.length) {
    rows.push(`
      <details class="gb-details">
        <summary>${ICONS.chevron}Samples &amp; interpolations<span class="gb-count">${relRows.length}</span></summary>
        <div class="gb-details-wrap"><div class="gb-details-body">${relRows.join("")}</div></div>
      </details>
    `);
  }

  if (!rows.length) {
    label.style.display = "none";
    container.style.display = "none";
    return;
  }
  container.innerHTML = rows.join("");
  const details = container.querySelector(".gb-details");
  if (details) animateDetails(details);
  label.style.display = "flex";
  container.style.display = "grid";
}

// ── Share image (modelled on Lyric Share's card / story sheet) ─────────────────
const SHARE_OPTS_KEY = "geniusBlurb:share";

function loadShareOpts() {
  const defaults = { format: "card", facts: true, mark: "text" };
  try { return { ...defaults, ...JSON.parse(Spicetify.LocalStorage.get(SHARE_OPTS_KEY) || "{}") }; }
  catch { return defaults; }
}
function saveShareOpts(o) {
  try { Spicetify.LocalStorage.set(SHARE_OPTS_KEY, JSON.stringify({ format: o.format, facts: o.facts, mark: o.mark })); } catch {}
}

const hexOf = (r, g, b) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
const rgbOf = (c) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
  return m ? [1, 2, 3].map((i) => parseInt(m[i], 16)) : [0, 0, 0];
};
const luminance = (c) => {
  const [r, g, b] = rgbOf(c).map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
// Black or white text, whichever contrasts more.
const textOn = (bg) => {
  const L = luminance(bg);
  return (L + 0.05) / 0.05 > 1.05 / (L + 0.05) ? "#121212" : "#ffffff";
};
// Pull near-white colours down a little so cards don't look washed out.
function cardSafe(c) {
  let [r, g, b] = rgbOf(c);
  for (let i = 0; i < 8 && luminance(hexOf(r, g, b)) > 0.75; i++) [r, g, b] = [r * 0.9, g * 0.9, b * 0.9];
  return hexOf(r, g, b);
}

async function sharePalette(uri) {
  const out = [];
  try {
    const c = await Spicetify.colorExtractor?.(uri);
    if (c) for (const k of ["VIBRANT", "DARK_VIBRANT", "PROMINENT", "DESATURATED", "VIBRANT_NON_ALARMING"]) if (c[k]) out.push(c[k]);
  } catch {}
  const unique = [];
  for (const c of out.map((c) => cardSafe(c.startsWith("#") ? c : "#" + c))) {
    if (!unique.some((u) => rgbOf(u).reduce((s, v, i) => s + Math.abs(v - rgbOf(c)[i]), 0) < 40)) unique.push(c);
  }
  unique.push("#121212");
  return unique.slice(0, 5);
}

const shareImgCache = new Map();
function loadImage(url) {
  if (!url) return Promise.resolve(null);
  if (!shareImgCache.has(url)) {
    shareImgCache.set(url, new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous"; // keeps the canvas exportable
      img.onload = () => resolve(img);
      img.onerror = () => { shareImgCache.delete(url); resolve(null); };
      img.src = url;
    }));
  }
  return shareImgCache.get(url);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Split a single word that's wider than the line (e.g. a URL) into pieces that fit.
function breakLongWord(ctx, word, maxW) {
  if (ctx.measureText(word).width <= maxW) return [word];
  const parts = [];
  let part = "";
  for (const ch of word) {
    if (part && ctx.measureText(part + ch).width > maxW) { parts.push(part); part = ch; }
    else part += ch;
  }
  if (part) parts.push(part);
  return parts;
}

function wrapText(ctx, text, maxW) {
  const lines = [];
  let line = "";
  for (const w of text.split(/\s+/).filter(Boolean).flatMap((w) => breakLongWord(ctx, w, maxW))) {
    const test = line ? `${line} ${w}` : w;
    if (line && ctx.measureText(test).width > maxW) { lines.push(line); line = w; }
    else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

function ellipsize(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  while (text.length > 1 && ctx.measureText(text + "…").width > maxW) text = text.slice(0, -1);
  return text.trimEnd() + "…";
}

// Wrap paragraphs into at most maxLines lines; a null entry marks a paragraph break.
function layoutParagraphs(ctx, text, maxW, maxLines) {
  const out = [];
  const paras = String(text).split(/\n+/).map((p) => p.trim()).filter(Boolean);
  let used = 0;
  for (let p = 0; p < paras.length && used < maxLines; p++) {
    if (p > 0) out.push(null);
    const lines = wrapText(ctx, paras[p], maxW);
    for (let i = 0; i < lines.length; i++) {
      if (used === maxLines) break;
      const isLast = used === maxLines - 1 && (i < lines.length - 1 || p < paras.length - 1);
      out.push(isLast ? ellipsize(ctx, lines[i].replace(/[\s.,;:!?-]*$/, "") + "…", maxW) : lines[i]);
      used++;
    }
  }
  return out;
}

// Draw a PNG recoloured to `color` using only its alpha (offscreen tint), e.g. the Genius wordmark.
function drawTinted(ctx, img, x, y, w, h, color, crop) {
  if (!img) return;
  const pw = Math.max(1, Math.round(w)), ph = Math.max(1, Math.round(h));
  const off = document.createElement("canvas");
  off.width = pw;
  off.height = ph;
  const o = off.getContext("2d");
  o.imageSmoothingQuality = "high";
  if (crop) o.drawImage(img, crop.x, crop.y, crop.size, crop.size, 0, 0, pw, ph);
  else o.drawImage(img, 0, 0, pw, ph);
  o.globalCompositeOperation = "source-in";
  o.fillStyle = color;
  o.fillRect(0, 0, pw, ph);
  ctx.drawImage(off, x, y, w, h);
}

function shareFacts(data) {
  const rows = [];
  if (data.album) rows.push([data.albumLabel || "Album", data.album]);
  if (data.releaseDate) rows.push(["Released", formatReleaseDate(data.releaseDate)]);
  if (data.producers?.length) rows.push([data.producers.length > 1 ? "Producers" : "Producer", data.producers.join(", ")]);
  if (data.writers?.length && rows.length < 3) rows.push([data.writers.length > 1 ? "Writers" : "Writer", data.writers.join(", ")]);
  return rows.slice(0, 3);
}

/** The card itself at width W (k scales the type, e.g. for stories). Returns a canvas. */
function drawShareCard({ W, k = 1, track, art, wordmark, logo, mark = "text", bg, font, content, facts }) {
  const s = W / 1080;
  const pad = 84 * s;
  const artSize = 150 * s;
  const fg = textOn(bg);
  const inner = W - pad * 2;
  const m = document.createElement("canvas").getContext("2d");
  const ops = [];
  let y = pad + artSize + 64 * s;

  const text = (str, { size, weight = 500, alpha = 1, lh = 1.4, maxLines = 99, indent = 0, spacing = 0 }) => {
    const px = size * s * k;
    const f = `${weight} ${px}px ${font}`;
    m.font = f;
    if ("letterSpacing" in m) m.letterSpacing = `${spacing * s}px`;
    const lines = layoutParagraphs(m, str, inner - indent, maxLines);
    const top = y;
    for (const l of lines) y += l === null ? px * 0.55 : px * lh;
    ops.push({ type: "text", f, px, lh, alpha, lines, x: pad + indent, y: top, spacing });
    return { top, bottom: y - px * (lh - 1) };
  };

  if (content.kind === "annotation") {
    const quote = text(content.fragment, { size: 60, weight: 700, lh: 1.2, maxLines: 4, indent: 34 * s });
    ops.push({ type: "bar", x: pad, y: quote.top + 4 * s, h: quote.bottom - quote.top });
    y += 30 * s;
    text(content.annotation, { size: 38, alpha: 0.86, maxLines: 11 });
  } else if (content.kind === "about") {
    text("ABOUT THIS SONG", { size: 28, weight: 700, alpha: 0.62, lh: 1, spacing: 3 });
    y += 22 * s;
    text(content.text, { size: 42, alpha: 0.92, maxLines: 13 });
  }

  if (facts.length) {
    if (content.kind !== "facts") { y += 26 * s; ops.push({ type: "rule", y }); y += 44 * s; }
    const keyPx = 32 * s * k;
    m.font = `500 ${keyPx}px ${font}`;
    const keyW = Math.max(...facts.map(([key]) => m.measureText(key).width)) + 30 * s;
    for (const [key, val] of facts) {
      m.font = `700 ${keyPx}px ${font}`;
      // Wrap long values (e.g. several producers) onto extra lines; the card grows to fit.
      const lines = layoutParagraphs(m, val, inner - keyW, 3);
      ops.push({ type: "fact", key, lines, y, px: keyPx, keyW });
      y += keyPx * 1.3 * lines.length + keyPx * 0.25;
    }
    y -= keyPx * 0.55;
  }

  const H = Math.round(y + pad);

  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext("2d");
  roundRect(ctx, 0, 0, W, H, 44 * s);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.save();
  ctx.clip();

  // Header: cover + title + artist
  if (art) {
    ctx.save();
    roundRect(ctx, pad, pad, artSize, artSize, 14 * s);
    ctx.clip();
    ctx.drawImage(art, pad, pad, artSize, artSize);
    ctx.restore();
  } else {
    roundRect(ctx, pad, pad, artSize, artSize, 14 * s);
    ctx.fillStyle = "rgba(255,255,255,0.15)";
    ctx.fill();
  }
  // Genius branding top-right, centred on the cover art: the "GENIUS" wordmark, the logo, or nothing
  const useLogo = mark === "logo" && logo;
  const showMark = mark !== "none";
  const mH = useLogo ? 72 * s : 26 * s;
  const mW = useLogo ? mH : mH * GENIUS_WORDMARK_RATIO;
  const tx = pad + artSize + 36 * s;
  const tw = W - tx - pad - (showMark ? mW + 32 * s : 0); // keep long titles clear of the branding
  if (showMark) {
    ctx.globalAlpha = useLogo ? 0.9 : 0.85;
    drawTinted(ctx, useLogo ? logo : wordmark, W - pad - mW, pad + (artSize - mH) / 2, mW, mH, fg, useLogo ? GENIUS_LOGO_CROP : null);
    ctx.globalAlpha = 1;
  }
  ctx.fillStyle = fg;
  ctx.textBaseline = "alphabetic";
  ctx.font = `700 ${46 * s}px ${font}`;
  ctx.fillText(ellipsize(ctx, track.title, tw), tx, pad + artSize / 2 - 6 * s);
  ctx.globalAlpha = 0.72;
  ctx.font = `500 ${38 * s}px ${font}`;
  ctx.fillText(ellipsize(ctx, track.artist, tw), tx, pad + artSize / 2 + 46 * s);
  ctx.globalAlpha = 1;

  ctx.textBaseline = "top";
  for (const op of ops) {
    if (op.type === "text") {
      ctx.font = op.f;
      if ("letterSpacing" in ctx) ctx.letterSpacing = `${op.spacing * s}px`;
      ctx.globalAlpha = op.alpha;
      let ly = op.y;
      for (const l of op.lines) {
        if (l === null) { ly += op.px * 0.55; continue; }
        ctx.fillText(l, op.x, ly);
        ly += op.px * op.lh;
      }
      if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
    } else if (op.type === "bar") {
      ctx.globalAlpha = 0.4;
      roundRect(ctx, op.x, op.y, 8 * s, op.h, 4 * s);
      ctx.fill();
    } else if (op.type === "rule") {
      ctx.globalAlpha = 0.18;
      ctx.fillRect(pad, op.y, inner, Math.max(1, 2 * s));
    } else if (op.type === "fact") {
      ctx.globalAlpha = 0.6;
      ctx.font = `500 ${op.px}px ${font}`;
      ctx.fillText(op.key, pad, op.y);
      ctx.globalAlpha = 1;
      ctx.font = `700 ${op.px}px ${font}`;
      op.lines.forEach((l, i) => ctx.fillText(l, pad + op.keyW, op.y + i * op.px * 1.3));
    }
  }

  ctx.restore();
  return cv;
}

/** Full share image: the card alone, or the card on a 9:16 story background. */
function renderShare(state) {
  if (state.format === "card") return drawShareCard({ ...state, W: 1080 });
  const W = 1080, H = 1920;
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = state.bg;
  ctx.fillRect(0, 0, W, H);
  if (state.art) {
    ctx.save();
    ctx.filter = "blur(60px) saturate(1.3)";
    const side = H * 1.2;
    ctx.drawImage(state.art, (W - side) / 2, (H - side) / 2, side, side);
    ctx.restore();
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(0, 0, W, H);
  }
  const card = drawShareCard({ ...state, W: 960, k: 1.15 });
  const scale = Math.min(1, (H - 240) / card.height);
  const cw = card.width * scale, ch = card.height * scale;
  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = 50;
  ctx.shadowOffsetY = 16;
  ctx.drawImage(card, (W - cw) / 2, (H - ch) / 2, cw, ch);
  return cv;
}

async function openShareSheet() {
  const data = currentSongData;
  const meta = Spicetify.Player.data?.item;
  if (!data || !meta) {
    Spicetify.showNotification?.("Nothing to share yet");
    return;
  }
  if (shareOpening || document.querySelector(".gb-share-overlay")) return;
  shareOpening = true;
  try {
    await buildShareSheet(data, meta);
  } finally {
    shareOpening = false;
  }
}

let shareOpening = false;

async function buildShareSheet(data, meta) {

  const artUrl = spotifyArt(meta);
  const font = getComputedStyle(document.body).fontFamily || "sans-serif";
  const [art, colors, wordmark, logo] = await Promise.all([
    loadImage(artUrl), sharePalette(meta.uri), loadImage(GENIUS_WORDMARK_PNG), loadImage(GENIUS_LOGO_PNG),
  ]);
  try { await document.fonts?.load?.(`700 40px ${font}`); } catch {}

  // What can go on the card: the description, then each annotated lyric.
  const choices = [];
  if (data.description) choices.push({ kind: "about", text: data.description });
  for (const r of data.referents || []) choices.push({ kind: "annotation", fragment: r.fragment, annotation: r.annotation });
  const allFacts = shareFacts(data);
  if (!choices.length) choices.push({ kind: "facts" });

  // Preselect the annotation for the line playing right now, if there is one.
  let selected = 0;
  const lineNow = document.getElementById("genius-panel-line-text")?.textContent;
  if (lineNow && document.getElementById("genius-panel-line")?.style.display !== "none") {
    const match = findLineAnnotation(lineNow, data.referents);
    const i = choices.findIndex((c) => c.kind === "annotation" && c.fragment === match?.fragment);
    if (i >= 0) selected = i;
  }

  const opts = loadShareOpts();
  const state = {
    track: { title: data.title || meta.name, artist: data.artist || meta.artists?.[0]?.name || "" },
    art, wordmark, logo, mark: opts.mark, font, bg: colors[0], format: opts.format, wantFacts: opts.facts,
  };

  const overlay = document.createElement("div");
  overlay.className = "gb-share-overlay";
  overlay.innerHTML = `
    <div class="gb-share" role="dialog" aria-label="Share song info">
      <div class="gb-glow"></div>
      <header class="gb-share-head">
        ${artUrl ? `<img src="${escapeHtml(artUrl)}" alt="" />` : ""}
        <div class="gb-meta">
          <div class="gb-kicker">Share song info</div>
          <div class="gb-share-title">${escapeHtml(state.track.title)}<span> · ${escapeHtml(state.track.artist)}</span></div>
        </div>
        <button class="gb-icon gb-share-x" title="Close (Esc)">${ICONS.close}</button>
      </header>
      <div class="gb-share-left">
        <div class="gb-share-hint">Choose what goes on the image</div>
        <div class="gb-share-list"></div>
        <label class="gb-switch" ${allFacts.length ? "" : "hidden"}>
          <input type="checkbox" /><span class="gb-switch-track"></span>Include song facts
        </label>
      </div>
      <div class="gb-share-right">
        <div class="gb-tabs">
          <button data-format="card">Card<small>Image</small></button>
          <button data-format="story">Story<small>9:16</small></button>
        </div>
        <div class="gb-stage"><div class="gb-canvas"></div></div>
        <div class="gb-share-opts">
          <div class="gb-swatches"></div>
          <div class="gb-seg" role="radiogroup" aria-label="Genius branding" title="Genius branding on the image">
            <button data-mark="text" role="radio">Text</button>
            <button data-mark="logo" role="radio">Logo</button>
            <button data-mark="none" role="radio">None</button>
          </div>
          <div class="gb-share-actions">
            <button class="gb-act icon" data-act="save" title="Save as PNG">${ICONS.save}</button>
            <button class="gb-act primary" data-act="copy">${ICONS.copy}<span>Copy image</span></button>
          </div>
        </div>
      </div>
    </div>`;
  const sheet = overlay.querySelector(".gb-share");
  sheet.style.setProperty("--tint", state.bg);
  if (artUrl) overlay.querySelector(".gb-glow").style.backgroundImage = `url("${artUrl}")`;
  overlay.querySelector(".gb-share-head img")?.addEventListener("error", (e) => e.target.remove());

  // Left column: one selectable row per choice
  const list = overlay.querySelector(".gb-share-list");
  let annotationsLabelled = false;
  const rows = choices.map((c, i) => {
    if (c.kind === "annotation" && !annotationsLabelled) {
      annotationsLabelled = true;
      const n = choices.filter((x) => x.kind === "annotation").length;
      list.insertAdjacentHTML("beforeend", `<div class="gb-label" style="display:flex">Annotations · ${n}</div>`);
    }
    const row = document.createElement("button");
    row.className = "gb-opt";
    if (c.kind === "about") {
      row.innerHTML = `<span class="gb-opt-kicker">About this song</span><span class="gb-opt-body">${escapeHtml(c.text)}</span>`;
    } else if (c.kind === "annotation") {
      row.innerHTML = `<span class="gb-opt-quote">${escapeHtml(c.fragment)}</span><span class="gb-opt-body">${escapeHtml(c.annotation)}</span>`;
    } else {
      row.innerHTML = `<span class="gb-opt-kicker">Song facts</span><span class="gb-opt-body">${escapeHtml(allFacts.map((f) => f[1]).join(" · ") || "Title and artist")}</span>`;
    }
    row.insertAdjacentHTML("beforeend", `<span class="gb-tick"></span>`);
    row.addEventListener("click", () => { selected = i; refresh(); });
    list.appendChild(row);
    return row;
  });

  const factsToggle = overlay.querySelector(".gb-switch input");
  factsToggle.checked = state.wantFacts;
  factsToggle.addEventListener("change", () => {
    state.wantFacts = factsToggle.checked;
    saveShareOpts({ format: state.format, facts: state.wantFacts, mark: state.mark });
    refresh();
  });

  const markBtns = [...overlay.querySelectorAll(".gb-seg button")];
  markBtns.forEach((b) => b.addEventListener("click", () => {
    state.mark = b.dataset.mark;
    saveShareOpts({ format: state.format, facts: state.wantFacts, mark: state.mark });
    refresh();
  }));

  const tabs = [...overlay.querySelectorAll(".gb-tabs button")];
  tabs.forEach((t) => t.addEventListener("click", () => {
    state.format = t.dataset.format;
    saveShareOpts({ format: state.format, facts: state.wantFacts, mark: state.mark });
    refresh();
  }));

  const swatchBox = overlay.querySelector(".gb-swatches");
  const swatches = colors.map((c) => {
    const b = document.createElement("button");
    b.className = "gb-sw";
    b.title = c;
    b.style.background = c;
    b.addEventListener("click", () => setColor(c));
    swatchBox.appendChild(b);
    return b;
  });
  const custom = document.createElement("label");
  custom.className = "gb-sw gb-sw-custom";
  custom.title = "Pick any colour";
  custom.innerHTML = `<input type="color" />`;
  const picker = custom.querySelector("input");
  picker.value = state.bg;
  picker.addEventListener("input", () => setColor(picker.value));
  swatchBox.appendChild(custom);

  function setColor(c) {
    state.bg = c;
    sheet.style.setProperty("--tint", c);
    refresh();
  }

  const stage = overlay.querySelector(".gb-canvas");
  function refresh() {
    rows.forEach((r, i) => r.classList.toggle("sel", i === selected));
    tabs.forEach((t) => t.classList.toggle("on", t.dataset.format === state.format));
    markBtns.forEach((b) => {
      const on = b.dataset.mark === state.mark;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", String(on));
    });
    swatches.forEach((sw) => sw.classList.toggle("on", sw.title === state.bg));
    custom.classList.toggle("on", !colors.includes(state.bg));
    const content = choices[selected];
    const facts = content.kind === "facts" || state.wantFacts ? allFacts : [];
    state.content = content;
    state.facts = facts;
    const cv = renderShare(state);
    cv.classList.toggle("story", state.format === "story");
    stage.replaceChildren(cv);
  }

  const toBlob = () => new Promise((res, rej) =>
    renderShare(state).toBlob((b) => (b ? res(b) : rej(new Error("render failed"))), "image/png"));

  const copyBtn = overlay.querySelector('[data-act="copy"]');
  const saveBtn = overlay.querySelector('[data-act="save"]');
  const flash = (btn, label) => {
    const span = btn.querySelector("span");
    const prev = span?.textContent;
    btn.classList.add("done");
    if (span && label) span.textContent = label;
    setTimeout(() => { btn.classList.remove("done"); if (span) span.textContent = prev; }, 1600);
  };

  copyBtn.addEventListener("click", async () => {
    try {
      const blob = await toBlob();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      flash(copyBtn, "Copied");
    } catch (e) {
      console.warn("[geniusBlurb] copy image failed", e);
      Spicetify.showNotification?.("Couldn't copy the image — try saving it instead", true);
    }
  });

  saveBtn.addEventListener("click", async () => {
    try {
      const blob = await toBlob();
      const name = `${state.track.artist} - ${state.track.title} (Genius).png`.replace(/[\\/:*?"<>|]/g, "");
      if (globalThis.showSaveFilePicker) {
        try {
          const handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: "PNG image", accept: { "image/png": [".png"] } }] });
          const w = await handle.createWritable();
          await w.write(blob);
          await w.close();
          flash(saveBtn);
          Spicetify.showNotification?.("Image saved");
          return;
        } catch (e) {
          if (e?.name === "AbortError") return;
        }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      flash(saveBtn);
      Spicetify.showNotification?.("Image saved to Downloads");
    } catch (e) {
      console.warn("[geniusBlurb] save image failed", e);
      Spicetify.showNotification?.("Couldn't save the image", true);
    }
  });

  const close = () => {
    window.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation(); // don't also close the panel underneath
    close();
  };
  window.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) close(); });
  overlay.querySelector(".gb-share-x").addEventListener("click", close);

  document.body.appendChild(overlay);
  refresh();
  rows[selected]?.scrollIntoView({ block: "nearest" });
}

// Smooth expand/collapse for the Samples & interpolations dropdown (JS so it works on older Chromium too).
function animateDetails(details) {
  const summary = details.querySelector("summary");
  const body = details.querySelector(".gb-details-wrap"); // unpadded, so padding animates with it
  let anim = null;
  summary.addEventListener("click", (e) => {
    e.preventDefault();
    const quick = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const from = anim ? body.getBoundingClientRect().height : null; // reverse smoothly mid-animation
    anim?.cancel();
    const opening = !details.classList.contains("expanded");
    details.classList.toggle("expanded", opening);
    if (opening) {
      details.open = true;
      const h = body.scrollHeight;
      anim = body.animate(
        [{ height: `${from ?? 0}px`, opacity: from == null ? 0 : 1 }, { height: `${h}px`, opacity: 1 }],
        { duration: quick ? 0 : 240, easing: "cubic-bezier(.2,.8,.2,1)" }
      );
      anim.onfinish = () => {
        anim = null;
        details.scrollIntoView({ block: "nearest", behavior: quick ? "auto" : "smooth" });
      };
    } else {
      const h = from ?? body.getBoundingClientRect().height;
      anim = body.animate(
        [{ height: `${h}px`, opacity: 1 }, { height: "0px", opacity: 0 }],
        { duration: quick ? 0 : 180, easing: "cubic-bezier(.4,0,1,1)" }
      );
      anim.onfinish = () => { anim = null; details.open = false; };
    }
  });
}

// ── Live line-sync ticker ────────────────────────────────────────────────────
function startLineTicker() {
  if (lineSyncInterval) return;
  lineSyncInterval = setInterval(tickLineSync, 400);
}

function stopLineTicker() {
  clearInterval(lineSyncInterval);
  lineSyncInterval = null;
}

function tickLineSync() {
  const lineSection = document.getElementById("genius-panel-line");
  if (!lineSection) return;

  if (!currentSongData?.lyrics?.length || typeof Spicetify.Player.getProgress !== "function") {
    lineSection.style.display = "none";
    return;
  }

  const progress = Spicetify.Player.getProgress();
  const idx = currentSongData.lyrics.findIndex(
    (l) => progress >= l.startMs && progress < (l.endMs ?? Infinity)
  );
  if (idx === lastLineIndex) return;
  lastLineIndex = idx;
  if (idx === -1) {
    // e.g. seeked back before the first lyric: don't leave the last annotation up
    lineSection.style.display = "none";
    return;
  }

  const line = currentSongData.lyrics[idx];
  const match = findLineAnnotation(line.text, currentSongData.referents);

  if (match && line.text.trim()) {
    document.getElementById("genius-panel-line-text").textContent = line.text;
    document.getElementById("genius-panel-line-annotation").innerHTML = textToHtml(match.annotation);
    // Re-trigger the fade-in for each new annotated line.
    lineSection.style.display = "none";
    void lineSection.offsetWidth;
    lineSection.style.display = "block";
  } else {
    lineSection.style.display = "none";
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
function main() {
  addStyles();
  buildUI();
  // Prefetch immediately for current song
  fetchGeniusData().catch(() => {});
  console.log("[geniusBlurb] Extension loaded ✓");
}
// ── Wait for Spicetify to be ready ───────────────────────────────────────────
// Kept at the bottom so every top-level const above is initialised before main() can run.
(function init() {
  if (typeof Spicetify === "undefined" || !Spicetify.Player || !Spicetify.Platform || !Spicetify.PopupModal) {
    setTimeout(init, 100);
    return;
  }
  main();
})();

})();
