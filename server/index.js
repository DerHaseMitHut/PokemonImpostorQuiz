import express from "express";
import http from "http";
import cors from "cors";
import { Server } from "socket.io";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import crypto from "crypto";
import multer from "multer";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT ? Number(process.env.PORT) : 3001;
const LOCK_TTL_MS = 15000; // reservation timeout safety net
const ACTIVITY_TTL_MS = 5000; // activity toast visibility

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

// --------------------------------------------------
// Optional: image upload (Option A) via Supabase Storage
// --------------------------------------------------
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || "quiz-images";

const supabase = SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  : null;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }
});

app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    if (!supabase) {
      return res.status(501).json({ ok: false, error: "Supabase Upload ist nicht konfiguriert. Setze SUPABASE_URL und SUPABASE_SERVICE_ROLE_KEY (und optional SUPABASE_BUCKET)." });
    }
    if (!req.file) {
      return res.status(400).json({ ok: false, error: "Kein File erhalten (field: file)." });
    }

    const folder = String(req.body?.folder || "uploads").replace(/[^a-zA-Z0-9_\-\/]/g, "");
    const ext = path.extname(req.file.originalname || "") || ".png";
    const base = path.basename(req.file.originalname || "image" + ext, ext).slice(0, 60).replace(/[^a-zA-Z0-9_\-]/g, "_");
    const rand = crypto.randomBytes(6).toString("hex");
    const objectPath = `${folder}/${Date.now()}_${base}_${rand}${ext}`;

    const { error: upErr } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(objectPath, req.file.buffer, { contentType: req.file.mimetype, upsert: false });
    if (upErr) throw upErr;

    const { data: pub } = supabase.storage.from(SUPABASE_BUCKET).getPublicUrl(objectPath);
    return res.json({ ok: true, url: pub?.publicUrl, path: objectPath, bucket: SUPABASE_BUCKET });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

app.use("/public", express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

// ---------------- Rounds persistence ----------------
const roundsPath = path.join(__dirname, "data", "rounds.json");

function loadRounds() {
  try {
    const raw = fs.readFileSync(roundsPath, "utf8");
    const parsed = JSON.parse(raw);
    // Ensure keys exist
    return {
      aufzaehlen: parsed.aufzaehlen ?? [],
      trifft: parsed.trifft ?? [],
      sortieren: parsed.sortieren ?? [],
      fehler: parsed.fehler ?? [],
      fakten: parsed.fakten ?? []
    };
  } catch (e) {
    return { aufzaehlen: [], trifft: [], sortieren: [], fehler: [], fakten: [] };
  }
}

function saveRounds(rounds) {
  fs.writeFileSync(roundsPath, JSON.stringify(rounds, null, 2), "utf8");
}

let rounds = loadRounds();

function roundsListForClient() {
  const pick = (arr) => arr.map((r) => ({ id: r.id, name: r.name }));
  return {
    aufzaehlen: pick(rounds.aufzaehlen),
    trifft: pick(rounds.trifft),
    sortieren: pick(rounds.sortieren),
    fehler: pick(rounds.fehler),
    fakten: pick(rounds.fakten)
  };
}

function getRound(category, roundId) {
  const arr = rounds[category] ?? [];
  return arr.find((r) => r.id === roundId) ?? null;
}

// ---------------- Room state ----------------

/**
 * Room model:
 * {
 *   code,
 *   players: Map<playerId, {id,name,socketId,connected,joinedAt}>,
 *   hostId: playerId,
 *   phase: 'HUB'|'IN_ROUND'|'REVEAL',
 *   locked: boolean,
 *   active: {category, roundId} | null,
 *   game: object | null,
 * }
 */

const rooms = new Map(); // code -> room

function makeCode(len = 5) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function now() {
  return Date.now();
}

function deepClone(x) {
  return JSON.parse(JSON.stringify(x));
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function ensureHost(room) {
  const host = room.players.get(room.hostId);
  if (host && host.connected) return;
  // Pick earliest connected player
  const connected = [...room.players.values()].filter((p) => p.connected);
  connected.sort((a, b) => a.joinedAt - b.joinedAt);
  if (connected.length > 0) {
    room.hostId = connected[0].id;
  }
}

function sanitizeName(name) {
  const s = String(name ?? "").trim();
  if (!s) return "Spieler";
  return s.slice(0, 24);
}

function isHost(room, playerId) {
  return room.hostId === playerId;
}

function publicGameState(room, viewerId) {
  if (!room.game) return null;

  // Hide sensitive game data for some categories depending on phase / role.
  // This prevents players from reading solutions from devtools/network.
  if (room.game.category === "sortieren") {
    const g = room.game;
    const viewerIsHost = viewerId ? isHost(room, viewerId) : false;
    const out = { ...g };

    // Only reveal the solution order on REVEAL (or always for host).
    if (!viewerIsHost && room.phase !== "REVEAL") {
      out.solutionOrder = null;
    }
    if (room.phase !== "REVEAL") {
      out.reveal = null;
    }
    return out;
  }

  if (room.game.category !== "fakten") return room.game;

  const g = room.game;
  const viewerIsHost = viewerId ? isHost(room, viewerId) : false;
  const viewerIsSaboteur = viewerId && g.saboteurId && viewerId === g.saboteurId;
  const base = {
    category: g.category,
    stage: g.stage,
    prompt: g.prompt,
    pokemon: g.pokemon,
    teamPickPokemonId: g.teamPickPokemonId,
    factsRevision: g.factsRevision
  };

  // Sabotage selection phase: host needs to pick saboteur.
  if (g.stage === "PICK_SABOTEUR") {
    return viewerIsHost ? { ...base, saboteurId: g.saboteurId } : base;
  }

  // Sabotage phase: only host + saboteur see full info (solution + fact mappings).
  if (g.stage === "SABOTAGE") {
    if (viewerIsHost || viewerIsSaboteur) {
      return {
        ...base,
        saboteurId: g.saboteurId,
        saboteurReady: g.saboteurReady,
        facts: g.facts,
        solutionPokemonId: g.solutionPokemonId,
        sabotage: {
          actionUsed: Boolean(g.sabotage?.actionUsed),
          actionType: g.sabotage?.actionType || null,
          detail: g.sabotage?.detail || null
        }
      };
    }
    // Others wait.
    return { ...base };
  }

  // Live phase: everyone sees only the final facts text list.
  if (g.stage === "LIVE") {
    const factsText = Array.isArray(g.facts) ? g.facts.map((f) => f.text) : [];
    const out = { ...base, factsText };
    if (room.phase === "REVEAL") {
      out.solutionPokemonId = g.solutionPokemonId;
    }
    return out;
  }

  // Fallback
  return base;
}

function roomPublicState(room, viewerId) {
  const players = [...room.players.values()]
    .map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      isHost: p.id === room.hostId
    }))
    .sort((a, b) => (a.isHost === b.isHost ? 0 : a.isHost ? -1 : 1));

  let activeRound = null;
  if (room.active) {
    const r = getRound(room.active.category, room.active.roundId);
    activeRound = r
      ? {
          category: room.active.category,
          roundId: r.id,
          roundName: r.name,
          roundData: r.data
        }
      : {
          category: room.active.category,
          roundId: room.active.roundId,
          roundName: "(gelöscht)",
          roundData: null
        };
  }

  return {
    code: room.code,
    phase: room.phase,
    locked: room.locked,
    hostId: room.hostId,
    players,
    activity: Array.isArray(room.activity) ? room.activity : [],
    rounds: roundsListForClient(),
    activeRound,
    game: publicGameState(room, viewerId)
  };
}

function emitRoom(room) {
  for (const p of room.players.values()) {
    if (!p.connected || !p.socketId) continue;
    io.to(p.socketId).emit("room:state", roomPublicState(room, p.id));
  }
}

function addActivity(room, text) {
  if (!room) return;
  if (!room.activity) room.activity = [];
  const entry = {
    id: crypto.randomBytes(6).toString("hex"),
    ts: now(),
    ttlMs: ACTIVITY_TTL_MS,
    text: String(text ?? "").slice(0, 140)
  };
  room.activity.push(entry);
  while (room.activity.length > 4) room.activity.shift();
}

function playerDisplayName(room, playerId) {
  const p = room?.players?.get?.(playerId);
  return p?.name || "Spieler";
}

function makeEmptyEnumerateGrid(rows, cols) {
  const cells = [];
  for (let i = 0; i < rows * cols; i++) {
    cells.push({ text: "", ownerId: null, status: "neutral" });
  }
  return cells;
}

function initGameState(category, roundData) {
  if (category === "aufzaehlen") {
    const rows = Number(roundData?.rows ?? 5);
    const cols = Number(roundData?.cols ?? 5);
    return {
      category,
      question: roundData?.question ?? "",
      rows,
      cols,
      cells: makeEmptyEnumerateGrid(rows, cols)
    };
  }

  if (category === "trifft") {
    const items = Array.isArray(roundData?.items) ? roundData.items : [];
    const placements = {};
    const statuses = {};
    const locks = {};
    for (const it of items) {
      placements[it.id] = "pool";
      statuses[it.id] = "neutral";
      locks[it.id] = null;
    }
    return {
      category,
      thesis: roundData?.thesis ?? "",
      items,
      placements,
      statuses,
      locks, // itemId -> {by, expiresAt} | null
      feed: []
    };
  }

  if (category === "sortieren") {
    const items = Array.isArray(roundData?.items) ? roundData.items : [];
    const solutionOrder = Array.isArray(roundData?.solutionOrder) ? roundData.solutionOrder : items.map((i) => i.id);
    // Players should not see the pool in the same order the host entered the items.
    // Shuffle once at round start and keep it stable for all clients.
    const poolOrder = shuffleInPlace(items.map((i) => i.id).slice());
    const slots = new Array(items.length).fill(null);
    const locks = {};
    for (const it of items) locks[it.id] = null;
    return {
      category,
      axisLeftLabel: roundData?.axisLeftLabel ?? "",
      axisRightLabel: roundData?.axisRightLabel ?? "",
      items,
      poolOrder,
      slots, // itemId or null
      solutionOrder,
      locks, // itemId -> {by, expiresAt} | null
      reveal: null // { correctness: boolean[] }
    };
  }

  // Sabotierte Fakten (Saboteur-Phase -> Team-Phase -> Reveal)
  if (category === "fakten") {
    const pokemon = Array.isArray(roundData?.pokemon) ? roundData.pokemon : [];
    const facts = Array.isArray(roundData?.facts) ? roundData.facts : [];
    const normalizedFacts = facts.map((f) => ({
      id: String(f.id ?? crypto.randomBytes(6).toString("hex")),
      text: String(f.text ?? "").slice(0, 220),
      appliesToPokemonIds: Array.isArray(f.appliesToPokemonIds) ? f.appliesToPokemonIds.map(String) : null
    })).filter((f) => f.text.trim().length > 0);

    const normalizedPokemon = pokemon.map((p) => ({
      id: String(p.id ?? crypto.randomBytes(6).toString("hex")),
      name: String(p.name ?? "Pokémon").slice(0, 40),
      imgUrl: String(p.imgUrl ?? "")
    }));

    const fallbackSolution = normalizedPokemon[0]?.id ?? null;
    const solutionPokemonId = roundData?.solutionPokemonId ? String(roundData.solutionPokemonId) : fallbackSolution;

    return {
      category,
      prompt: String(roundData?.prompt ?? ""),
      pokemon: normalizedPokemon,
      solutionPokemonId,
      facts: normalizedFacts,
      stage: "PICK_SABOTEUR", // PICK_SABOTEUR | SABOTAGE | LIVE
      saboteurId: null,
      saboteurReady: false,
      sabotage: {
        actionUsed: false,
        actionType: null,
        snapshotFacts: null
      },
      factsRevision: null,
      teamPickPokemonId: null
    };
  }

  return { category };
}

function addFeed(room, text) {
  if (!room.game || room.game.category !== "trifft") return;
  room.game.feed.push({ t: now(), text });
  if (room.game.feed.length > 12) room.game.feed.splice(0, room.game.feed.length - 12);
}

function clearExpiredLocks(room) {
  if (!room.game) return;
  const cat = room.game.category;
  const t = now();
  if (cat === "trifft" || cat === "sortieren") {
    const locks = room.game.locks;
    let changed = false;
    for (const [itemId, lock] of Object.entries(locks)) {
      if (lock && lock.expiresAt <= t) {
        locks[itemId] = null;
        changed = true;
      }
    }
    if (changed) emitRoom(room);
  }
}

setInterval(() => {
  for (const room of rooms.values()) {
    clearExpiredLocks(room);
  }
}, 1000);

function releaseLocksByPlayer(room, playerId) {
  if (!room.game) return;
  const cat = room.game.category;
  if (cat !== "trifft" && cat !== "sortieren") return;
  const locks = room.game.locks;
  let changed = false;
  for (const [itemId, lock] of Object.entries(locks)) {
    if (lock?.by === playerId) {
      locks[itemId] = null;
      changed = true;
    }
  }
  if (changed) emitRoom(room);
}


function computeSortReveal(game) {
  const correctness = game.slots.map((itId, idx) => itId != null && itId === game.solutionOrder[idx]);
  return { correctness };
}

// ---------------- Socket handling ----------------

io.on("connection", (socket) => {
  socket.on("room:create", (payload, cb) => {
    try {
      const name = sanitizeName(payload?.name);
      let code = makeCode();
      while (rooms.has(code)) code = makeCode();

      const playerId = payload?.playerId ? String(payload.playerId) : `p_${Math.random().toString(36).slice(2, 10)}`;

      const room = {
        code,
        players: new Map(),
        hostId: playerId,
        phase: "HUB",
        locked: false,
        active: null,
        game: null,
        activity: [],
      };
      room.players.set(playerId, {
        id: playerId,
        name,
        socketId: socket.id,
        connected: true,
        joinedAt: now()
      });

      rooms.set(code, room);
      socket.join(code);
      emitRoom(room);
      cb?.({ ok: true, code, playerId });
    } catch (e) {
      cb?.({ ok: false, error: "create_failed" });
    }
  });

  socket.on("room:join", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const name = sanitizeName(payload?.name);
      const requestedPlayerId = payload?.playerId ? String(payload.playerId) : null;

      const room = rooms.get(code);
      if (!room) {
        cb?.({ ok: false, error: "room_not_found" });
        return;
      }

      // reconnect
      let player;
      let playerId = requestedPlayerId;
      if (playerId && room.players.has(playerId)) {
        player = room.players.get(playerId);
        player.socketId = socket.id;
        player.connected = true;
        player.name = name || player.name;
      } else {
        playerId = `p_${Math.random().toString(36).slice(2, 10)}`;
        player = {
          id: playerId,
          name,
          socketId: socket.id,
          connected: true,
          joinedAt: now()
        };
        room.players.set(playerId, player);
      }

      socket.join(code);
      ensureHost(room);
      emitRoom(room);
      cb?.({ ok: true, code, playerId });
    } catch (e) {
      cb?.({ ok: false, error: "join_failed" });
    }
  });

  socket.on("room:leave", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room) return cb?.({ ok: true });

      room.players.delete(playerId);
      ensureHost(room);
      emitRoom(room);
      socket.leave(code);
      if (room.players.size === 0) rooms.delete(code);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // ---------- Host round library ----------

  socket.on("rounds:createOrUpdate", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const category = String(payload?.category ?? "");
      const round = payload?.round;
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!round || !category || !round.id || !round.name) return cb?.({ ok: false, error: "bad_payload" });

      const arr = rounds[category];
      if (!Array.isArray(arr)) return cb?.({ ok: false, error: "bad_category" });

      const idx = arr.findIndex((r) => r.id === round.id);
      const sanitized = {
        id: String(round.id).trim(),
        name: String(round.name).trim().slice(0, 60),
        data: round.data ?? {}
      };
      if (idx >= 0) arr[idx] = sanitized;
      else arr.push(sanitized);

      saveRounds(rounds);
      emitRoom(room);
      cb?.({ ok: true });
    } catch (e) {
      cb?.({ ok: false, error: "save_failed" });
    }
  });

  socket.on("rounds:delete", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const category = String(payload?.category ?? "");
      const roundId = String(payload?.roundId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      const arr = rounds[category];
      if (!Array.isArray(arr)) return cb?.({ ok: false, error: "bad_category" });

      rounds[category] = arr.filter((r) => r.id !== roundId);
      saveRounds(rounds);

      // if currently active round deleted, keep active pointer (shows as deleted)
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false, error: "delete_failed" });
    }
  });

  socket.on("rounds:get", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const category = String(payload?.category ?? "");
      const roundId = String(payload?.roundId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      const round = getRound(category, roundId);
      if (!round) return cb?.({ ok: false, error: "round_not_found" });
      cb?.({ ok: true, round });
    } catch {
      cb?.({ ok: false, error: "get_failed" });
    }
  });

  // ---------- Host flow ----------

  socket.on("host:startRound", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const category = String(payload?.category ?? "");
      const roundId = String(payload?.roundId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });

      const round = getRound(category, roundId);
      if (!round) return cb?.({ ok: false, error: "round_not_found" });

      room.active = { category, roundId };
      room.phase = "IN_ROUND";
      room.locked = false;
      room.game = initGameState(category, round.data);
      room.activity = [];

      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false, error: "start_failed" });
    }
  });

  socket.on("host:lock", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      // For "fakten" game: locking only makes sense in LIVE stage.
      if (room.game?.category === "fakten" && room.game.stage !== "LIVE") {
        return cb?.({ ok: false, error: "bad_stage" });
      }
      room.locked = true;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("host:unlock", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (room.game?.category === "fakten" && room.game.stage !== "LIVE") {
        return cb?.({ ok: false, error: "bad_stage" });
      }
      if (room.game?.category === "fakten" && room.game.stage !== "LIVE") {
        return cb?.({ ok: false, error: "bad_stage" });
      }
      room.locked = false;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("host:reveal", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game) return cb?.({ ok: false, error: "no_game" });

      if (room.game.category === "fakten" && room.game.stage !== "LIVE") {
        return cb?.({ ok: false, error: "bad_stage" });
      }

      if (room.game?.category === "fakten" && room.game.stage !== "LIVE") {
        return cb?.({ ok: false, error: "bad_stage" });
      }

      room.phase = "REVEAL";
      if (room.game.category === "sortieren") {
        room.game.reveal = computeSortReveal(room.game);
      }

      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("host:hub", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });

      room.phase = "HUB";
      room.locked = false;
      room.active = null;
      room.game = null;
      room.activity = [];

      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // ---------------- Game events ----------------

  // Aufzählen
  socket.on("aufzaehlen:add", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const text = String(payload?.text ?? "").trim();
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "aufzaehlen") return cb?.({ ok: false, error: "bad_game" });
      if (!text) return cb?.({ ok: false, error: "empty" });

      const idx = room.game.cells.findIndex((c) => !c.text);
      if (idx === -1) return cb?.({ ok: false, error: "full" });

      room.game.cells[idx] = { text: text.slice(0, 60), ownerId: playerId, status: "neutral" };
      addActivity(room, `${playerDisplayName(room, playerId)} gibt „${text.slice(0, 60)}“ ein`);
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("aufzaehlen:delete", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const index = Number(payload?.index ?? -1);
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "aufzaehlen") return cb?.({ ok: false, error: "bad_game" });
      if (index < 0 || index >= room.game.cells.length) return cb?.({ ok: false, error: "bad_index" });

      const cell = room.game.cells[index];
      const canDelete = isHost(room, playerId) || cell.ownerId === playerId;
      if (!canDelete) return cb?.({ ok: false, error: "forbidden" });

      room.game.cells[index] = { text: "", ownerId: null, status: "neutral" };
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("aufzaehlen:clearAll", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "aufzaehlen") return cb?.({ ok: false, error: "bad_game" });

      room.game.cells = makeEmptyEnumerateGrid(room.game.rows, room.game.cols);
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("aufzaehlen:mark", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const index = Number(payload?.index ?? -1);
      const status = String(payload?.status ?? "neutral");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" && room.phase !== "REVEAL") return cb?.({ ok: false, error: "bad_state" });
      if (!isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "aufzaehlen") return cb?.({ ok: false, error: "bad_game" });
      if (index < 0 || index >= room.game.cells.length) return cb?.({ ok: false, error: "bad_index" });

      const allowed = new Set(["neutral", "correct", "wrong"]);
      if (!allowed.has(status)) return cb?.({ ok: false, error: "bad_status" });

      const cell = room.game.cells[index];
      if (!cell.text) return cb?.({ ok: false, error: "empty" });

      room.game.cells[index].status = status;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // Trifft zu / nicht zu
  socket.on("trifft:reserve", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "trifft") return cb?.({ ok: false, error: "bad_game" });

      const lock = room.game.locks[itemId];
      if (lock && lock.by !== playerId && lock.expiresAt > now()) {
        return cb?.({ ok: false, error: "already_locked" });
      }
      room.game.locks[itemId] = { by: playerId, expiresAt: now() + LOCK_TTL_MS };
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("trifft:release", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const room = rooms.get(code);
      if (!room || !room.game || room.game.category !== "trifft") return cb?.({ ok: false });
      const lock = room.game.locks[itemId];
      if (lock && (lock.by === playerId || isHost(room, playerId))) {
        room.game.locks[itemId] = null;
        emitRoom(room);
      }
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("trifft:place", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const zone = String(payload?.zone ?? "pool"); // pool|zu|nicht
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "trifft") return cb?.({ ok: false, error: "bad_game" });

      if (!room.game.placements.hasOwnProperty(itemId)) return cb?.({ ok: false, error: "bad_item" });
      if (!new Set(["pool", "zu", "nicht"]).has(zone)) return cb?.({ ok: false, error: "bad_zone" });

      const lock = room.game.locks[itemId];
      if (lock && lock.by !== playerId && lock.expiresAt > now()) {
        return cb?.({ ok: false, error: "not_owner" });
      }

      room.game.placements[itemId] = zone;
      room.game.locks[itemId] = null;

      const player = room.players.get(playerId);
      const it = room.game.items.find((i) => i.id === itemId);
      if (player && it) {
        const sideLabel = zone === "zu" ? "Trifft zu" : zone === "nicht" ? "Trifft nicht zu" : "zurückgelegt";
        addFeed(room, `${player.name} hat ${it.name} zu „${sideLabel}“ gelegt.`);
        if (zone === "zu" || zone === "nicht") {
          addActivity(room, `${player.name} legt ${it.name} zu ${sideLabel}`);
        }
      }

      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("trifft:mark", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const status = String(payload?.status ?? "neutral");
      const room = rooms.get(code);
      if (!room || !isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "trifft") return cb?.({ ok: false, error: "bad_game" });
      const allowed = new Set(["neutral", "correct", "wrong"]);
      if (!allowed.has(status)) return cb?.({ ok: false, error: "bad_status" });
      if (!room.game.statuses.hasOwnProperty(itemId)) return cb?.({ ok: false, error: "bad_item" });
      room.game.statuses[itemId] = status;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // Fehler finden

  // Clients can report the intrinsic size of the error image. This makes server-side
  // distance math robust even if the editor's width/height fields are not accurate.

  // Sortieren
  socket.on("sort:reserve", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "sortieren") return cb?.({ ok: false, error: "bad_game" });

      const lock = room.game.locks[itemId];
      if (lock && lock.by !== playerId && lock.expiresAt > now()) {
        return cb?.({ ok: false, error: "already_locked" });
      }
      room.game.locks[itemId] = { by: playerId, expiresAt: now() + LOCK_TTL_MS };
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("sort:release", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const room = rooms.get(code);
      if (!room || !room.game || room.game.category !== "sortieren") return cb?.({ ok: false });
      const lock = room.game.locks[itemId];
      if (lock && (lock.by === playerId || isHost(room, playerId))) {
        room.game.locks[itemId] = null;
        emitRoom(room);
      }
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("sort:place", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const itemId = String(payload?.itemId ?? "");
      const slotIndex = payload?.slotIndex === null || payload?.slotIndex === undefined ? null : Number(payload.slotIndex);
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "sortieren") return cb?.({ ok: false, error: "bad_game" });

      if (!room.game.items.find((i) => i.id === itemId)) return cb?.({ ok: false, error: "bad_item" });

      const lock = room.game.locks[itemId];
      if (lock && lock.by !== playerId && lock.expiresAt > now()) {
        return cb?.({ ok: false, error: "not_owner" });
      }

      // remove item from any slot
      const existingIdx = room.game.slots.findIndex((x) => x === itemId);
      if (existingIdx !== -1) room.game.slots[existingIdx] = null;

      if (slotIndex !== null) {
        if (slotIndex < 0 || slotIndex >= room.game.slots.length) return cb?.({ ok: false, error: "bad_slot" });
        // if slot occupied, swap back to pool
        room.game.slots[slotIndex] = itemId;
      }

      {
        const pName = playerDisplayName(room, playerId);
        const it = room.game.items.find((i) => i.id === itemId);
        if (it) {
          if (slotIndex === null) {
          } else {
            addActivity(room, `${pName} platziert ${it.name} auf Slot #${slotIndex + 1}`);
          }
        }
      }

      room.game.locks[itemId] = null;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // Sabotierte Fakten
  socket.on("fakten:selectSaboteur", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const saboteurId = String(payload?.saboteurId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "PICK_SABOTEUR") return cb?.({ ok: false, error: "bad_stage" });
      if (!room.players.has(saboteurId)) return cb?.({ ok: false, error: "bad_player" });

      room.game.saboteurId = saboteurId;
      room.game.stage = "SABOTAGE";
      room.game.saboteurReady = false;
      room.game.sabotage = { actionUsed: false, actionType: null, detail: null, snapshotFacts: null };
      room.game.teamPickPokemonId = null;
      room.locked = false;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("fakten:sabotage", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const actionType = String(payload?.actionType ?? ""); // delete|edit|add
      const targetFactId = payload?.targetFactId != null ? String(payload.targetFactId) : null;
      const newText = payload?.text != null ? String(payload.text) : "";
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "SABOTAGE") return cb?.({ ok: false, error: "bad_stage" });
      if (room.game.saboteurId !== playerId) return cb?.({ ok: false, error: "not_saboteur" });
      if (room.game.sabotage?.actionUsed) return cb?.({ ok: false, error: "already_used" });
      if (!new Set(["delete", "edit", "add"]).has(actionType)) return cb?.({ ok: false, error: "bad_action" });

      // Snapshot for undo
      room.game.sabotage.snapshotFacts = deepClone(room.game.facts);

      // Prepare detail for host UI (use indices from the snapshot order).
      const snap = room.game.sabotage.snapshotFacts || [];
      const detail = { index: null, oldText: null, newText: null };

      if (actionType === "delete") {
        if (!targetFactId) return cb?.({ ok: false, error: "bad_target" });
        const idx = snap.findIndex((f) => f.id === targetFactId);
        if (idx !== -1) {
          detail.index = idx + 1;
          detail.oldText = snap[idx]?.text ?? null;
        }
        room.game.facts = room.game.facts.filter((f) => f.id !== targetFactId);
      }

      if (actionType === "edit") {
        if (!targetFactId) return cb?.({ ok: false, error: "bad_target" });
        const idx = room.game.facts.findIndex((f) => f.id === targetFactId);
        if (idx === -1) return cb?.({ ok: false, error: "bad_target" });
        const snapIdx = snap.findIndex((f) => f.id === targetFactId);
        if (snapIdx !== -1) {
          detail.index = snapIdx + 1;
          detail.oldText = snap[snapIdx]?.text ?? null;
        }
        const t = newText.trim().slice(0, 220);
        if (!t) return cb?.({ ok: false, error: "empty" });
        detail.newText = t;
        room.game.facts[idx] = {
          ...room.game.facts[idx],
          text: t,
          // edited facts have no mapping
          appliesToPokemonIds: null
        };
      }

      if (actionType === "add") {
        const t = newText.trim().slice(0, 220);
        if (!t) return cb?.({ ok: false, error: "empty" });
        detail.index = snap.length + 1;
        detail.newText = t;
        room.game.facts.push({
          id: crypto.randomBytes(6).toString("hex"),
          text: t,
          appliesToPokemonIds: null
        });
      }

      shuffleInPlace(room.game.facts);
      room.game.sabotage.actionUsed = true;
      room.game.sabotage.actionType = actionType;
      room.game.sabotage.detail = detail;
      room.game.saboteurReady = false;

      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("fakten:undo", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "SABOTAGE") return cb?.({ ok: false, error: "bad_stage" });
      if (room.game.saboteurId !== playerId) return cb?.({ ok: false, error: "not_saboteur" });
      if (!room.game.sabotage?.actionUsed) return cb?.({ ok: false, error: "no_action" });
      if (!room.game.sabotage.snapshotFacts) return cb?.({ ok: false, error: "no_snapshot" });

      room.game.facts = deepClone(room.game.sabotage.snapshotFacts);
      room.game.sabotage = { actionUsed: false, actionType: null, detail: null, snapshotFacts: null };
      room.game.saboteurReady = false;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // Host can undo the sabotage if the saboteur made a mistake.
  socket.on("fakten:hostUndo", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "SABOTAGE") return cb?.({ ok: false, error: "bad_stage" });
      if (!room.game.sabotage?.actionUsed) return cb?.({ ok: false, error: "no_action" });
      if (!room.game.sabotage.snapshotFacts) return cb?.({ ok: false, error: "no_snapshot" });

      room.game.facts = deepClone(room.game.sabotage.snapshotFacts);
      room.game.sabotage = { actionUsed: false, actionType: null, detail: null, snapshotFacts: null };
      room.game.saboteurReady = false;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("fakten:ready", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "SABOTAGE") return cb?.({ ok: false, error: "bad_stage" });
      if (room.game.saboteurId !== playerId) return cb?.({ ok: false, error: "not_saboteur" });
      if (!room.game.sabotage?.actionUsed) return cb?.({ ok: false, error: "no_action" });
      room.game.saboteurReady = true;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("fakten:release", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND") return cb?.({ ok: false, error: "bad_state" });
      if (!isHost(room, playerId)) return cb?.({ ok: false, error: "not_host" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "SABOTAGE") return cb?.({ ok: false, error: "bad_stage" });
      if (!room.game.saboteurReady) return cb?.({ ok: false, error: "not_ready" });

      room.game.stage = "LIVE";
      room.game.factsRevision = crypto.randomBytes(6).toString("hex");
      room.game.teamPickPokemonId = null;
      room.locked = false;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  socket.on("fakten:pick", (payload, cb) => {
    try {
      const code = String(payload?.code ?? "").trim().toUpperCase();
      const playerId = String(payload?.playerId ?? "");
      const pokemonId = String(payload?.pokemonId ?? "");
      const room = rooms.get(code);
      if (!room || room.phase !== "IN_ROUND" || room.locked) return cb?.({ ok: false, error: "locked" });
      if (!room.game || room.game.category !== "fakten") return cb?.({ ok: false, error: "bad_game" });
      if (room.game.stage !== "LIVE") return cb?.({ ok: false, error: "bad_stage" });
      if (!room.game.pokemon.some((p) => p.id === pokemonId)) return cb?.({ ok: false, error: "bad_pokemon" });

      // toggle
      room.game.teamPickPokemonId = room.game.teamPickPokemonId === pokemonId ? null : pokemonId;
      emitRoom(room);
      cb?.({ ok: true });
    } catch {
      cb?.({ ok: false });
    }
  });

  // Disconnect
  socket.on("disconnect", () => {
    // mark player disconnected in any rooms
    for (const room of rooms.values()) {
      for (const p of room.players.values()) {
        if (p.socketId === socket.id) {
          p.connected = false;
          releaseLocksByPlayer(room, p.id);
          ensureHost(room);
          emitRoom(room);
        }
      }
      // cleanup empty rooms
      const hasConnected = [...room.players.values()].some((p) => p.connected);
      if (!hasConnected && room.players.size === 0) rooms.delete(room.code);
    }
  });
});

app.get("/health", (req, res) => res.json({ ok: true }));

server.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});
