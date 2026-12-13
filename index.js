// Mafia – authoritative game server.
// The server owns every secret. Clients only ever receive a per-player view
// of the state (see buildState), so other players' roles can't be read from
// the frontend, the network tab, or any API.

import express from "express";
import http from "http";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { Server } from "socket.io";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3001;

const MIN_PLAYERS = 4;
const MAX_PLAYERS = 16;
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const ROOM_TTL_MS = 1000 * 60 * 60 * 4;

/* ------------------------------------------------------------------ */
/* Setup                                                               */
/* ------------------------------------------------------------------ */

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(",") : true,
  },
});

/** @type {Map<string, any>} */
const rooms = new Map();

app.get("/health", (_req, res) => res.json({ ok: true, rooms: rooms.size }));

// Serve the built React app in production (single deployable service).
const distDir = path.resolve(__dirname, "../client/dist");
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get("*", (_req, res) => res.sendFile(path.join(distDir, "index.html")));
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

class GameError extends Error {}
const fail = (message) => {
  throw new GameError(message);
};

const randomId = () => crypto.randomBytes(4).toString("hex");

function makeCode() {
  for (;;) {
    let code = "";
    for (let i = 0; i < 5; i++) code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(code)) return code;
  }
}

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cleanName(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 14);
}

function reply(ack, payload) {
  if (typeof ack === "function") ack(payload);
}

const playersOf = (room) => [...room.players.values()];
const aliveOf = (room) => playersOf(room).filter((p) => p.alive);

function addLog(room, text) {
  room.log.push({ id: ++room.logId, text });
  if (room.log.length > 40) room.log.shift();
}

/* ------------------------------------------------------------------ */
/* Per-player state projection (the only thing clients ever see)       */
/* ------------------------------------------------------------------ */

function roleVisibleTo(room, target, viewerId) {
  if (!target.role) return false;
  if (target.id === viewerId) return true;
  if (room.phase === "gameOver") return true;
  if (!target.alive && room.settings.revealOnDeath) return true;
  return false;
}

function buildState(room, me) {
  const alive = aliveOf(room);
  const nightActed = alive.filter((p) => room.night.actions[p.id]).length;
  const voted = alive.filter((p) => room.votes[p.id] !== undefined).length;
  const myNight = room.night.actions[me.id];

  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    hostId: room.hostId,
    settings: room.settings,
    limits: { min: MIN_PLAYERS, max: MAX_PLAYERS },
    winner: room.phase === "gameOver" ? room.winner : null,
    players: playersOf(room).map((p) => ({
      id: p.id,
      name: p.name,
      alive: p.alive,
      connected: p.connected,
      isHost: p.id === room.hostId,
      seen: p.seen,
      role: roleVisibleTo(room, p, me.id) ? p.role : null,
    })),
    me: {
      id: me.id,
      name: me.name,
      isHost: me.id === room.hostId,
      alive: me.alive,
      role: me.role,
      investigations: me.role === "sheikh" ? me.investigations : [],
      lastSaved: me.role === "medic" ? room.medicLastSaved : null,
      nightDone: !!myNight,
      nightTarget: myNight ? myNight.target : null,
      vote: room.votes[me.id] ?? null,
    },
    night: { acted: nightActed, total: alive.length },
    voting: { voted, total: alive.length },
    nightReport: room.nightReport,
    voteReport: room.voteReport,
    seenCount: playersOf(room).filter((p) => p.seen).length,
    log: room.log,
  };
}

function pushState(room) {
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit("state", buildState(room, p));
  }
}

function cue(room, name, onlyPlayerId) {
  for (const p of room.players.values()) {
    if (!p.connected || !p.socketId) continue;
    if (onlyPlayerId && p.id !== onlyPlayerId) continue;
    io.to(p.socketId).emit("cue", name);
  }
}

/* ------------------------------------------------------------------ */
/* Game lifecycle                                                      */
/* ------------------------------------------------------------------ */
/*
  lobby -> reveal -> night -> dawn -> voting -> voteResult -> night -> ...
                                                  \-> gameOver (any time a side wins)
*/

function newRoom(code, host) {
  return {
    code,
    hostId: host.id,
    phase: "lobby",
    round: 0,
    players: new Map([[host.id, host]]),
    settings: { revealOnDeath: true },
    night: { actions: {} },
    votes: {},
    medicLastSaved: null,
    nightReport: null,
    voteReport: null,
    winner: null,
    log: [],
    logId: 0,
    lastActive: Date.now(),
  };
}

function newPlayer(name) {
  return {
    id: randomId(),
    token: crypto.randomUUID(),
    name,
    socketId: null,
    connected: false,
    alive: true,
    role: null,
    seen: false,
    investigations: [],
  };
}

function startGame(room) {
  const players = playersOf(room);
  if (players.length < MIN_PLAYERS) fail(`You need at least ${MIN_PLAYERS} players.`);
  if (players.some((p) => !p.connected)) fail("Wait for everyone to reconnect first.");

  const roles = shuffle(["killer", "sheikh", "medic", ...Array(players.length - 3).fill("citizen")]);
  players.forEach((p, i) => {
    p.role = roles[i];
    p.alive = true;
    p.seen = false;
    p.investigations = [];
  });

  room.phase = "reveal";
  room.round = 0;
  room.night = { actions: {} };
  room.votes = {};
  room.medicLastSaved = null;
  room.nightReport = null;
  room.voteReport = null;
  room.winner = null;
  room.log = [];
  addLog(room, "The game begins. Roles are dealt in secret.");
  cue(room, "start");
}

function beginNight(room) {
  room.phase = "night";
  room.round += 1;
  room.night = { actions: {} };
  room.votes = {};
  addLog(room, `Night ${room.round} falls.`);
  cue(room, "night");
}

function checkWinner(room) {
  const alive = aliveOf(room);
  const killers = alive.filter((p) => p.role === "killer").length;
  if (killers === 0) return "citizens";
  if (alive.length - killers <= killers) return "killer";
  return null;
}

function finishIfWon(room) {
  const winner = checkWinner(room);
  if (!winner) return false;
  room.phase = "gameOver";
  room.winner = winner;
  addLog(room, winner === "citizens" ? "The Killer is gone. The town wins." : "The Killer outnumbers the town. The Killer wins.");
  for (const p of room.players.values()) {
    const won = winner === "killer" ? p.role === "killer" : p.role !== "killer";
    cue(room, won ? "win" : "lose", p.id);
  }
  return true;
}

function resolveNight(room) {
  const alive = aliveOf(room);
  const killer = alive.find((p) => p.role === "killer");
  const medic = alive.find((p) => p.role === "medic");

  const killTarget = killer ? room.night.actions[killer.id]?.target ?? null : null;
  const saveTarget = medic ? room.night.actions[medic.id]?.target ?? null : null;
  room.medicLastSaved = saveTarget;

  let died = null;
  if (killTarget && killTarget !== saveTarget) {
    const victim = room.players.get(killTarget);
    if (victim?.alive) {
      victim.alive = false;
      died = victim;
    }
  }

  room.nightReport = {
    round: room.round,
    died: died
      ? { id: died.id, name: died.name, role: room.settings.revealOnDeath ? died.role : null }
      : null,
  };
  addLog(
    room,
    died
      ? `Night ${room.round}: ${died.name} was killed${room.settings.revealOnDeath ? ` (${died.role})` : ""}.`
      : `Night ${room.round}: nobody died.`
  );

  if (!finishIfWon(room)) {
    room.phase = "dawn";
    cue(room, died ? "eliminate" : "dawn");
  }
}

function startVoting(room) {
  room.phase = "voting";
  room.votes = {};
  addLog(room, `Day ${room.round}: voting opens.`);
  cue(room, "night"); // low gong re-used as a "serious moment" sting
}

function resolveVote(room) {
  const alive = aliveOf(room);
  const byTarget = new Map();
  const skipped = [];

  for (const voter of alive) {
    const t = room.votes[voter.id];
    if (!t || t === "skip") {
      skipped.push(voter.name);
      continue;
    }
    if (!byTarget.has(t)) byTarget.set(t, []);
    byTarget.get(t).push(voter.name);
  }

  const rows = [...byTarget.entries()]
    .map(([id, voters]) => ({ id, name: room.players.get(id).name, count: voters.length, voters }))
    .sort((a, b) => b.count - a.count);

  let eliminated = null;
  if (rows.length && (rows.length === 1 || rows[0].count > rows[1].count)) {
    const v = room.players.get(rows[0].id);
    v.alive = false;
    eliminated = { id: v.id, name: v.name, role: room.settings.revealOnDeath ? v.role : null };
  }

  room.voteReport = { round: room.round, tally: rows, skipped, eliminated };
  addLog(
    room,
    eliminated
      ? `Day ${room.round}: the town voted out ${eliminated.name}${eliminated.role ? ` (${eliminated.role})` : ""}.`
      : `Day ${room.round}: no majority, nobody was voted out.`
  );

  if (!finishIfWon(room)) {
    room.phase = "voteResult";
    cue(room, eliminated ? "eliminate" : "result");
  }
}

function resetToLobby(room) {
  for (const [id, p] of room.players) {
    if (!p.connected) room.players.delete(id);
  }
  for (const p of room.players.values()) {
    p.alive = true;
    p.role = null;
    p.seen = false;
    p.investigations = [];
  }
  room.phase = "lobby";
  room.round = 0;
  room.night = { actions: {} };
  room.votes = {};
  room.medicLastSaved = null;
  room.nightReport = null;
  room.voteReport = null;
  room.winner = null;
  room.log = [];
  addLog(room, "New game. Waiting in the lobby.");
}

/* ------------------------------------------------------------------ */
/* Socket handlers                                                     */
/* ------------------------------------------------------------------ */

io.on("connection", (socket) => {
  socket.data = {};

  const attach = (room, player) => {
    player.socketId = socket.id;
    player.connected = true;
    socket.data.code = room.code;
    socket.data.playerId = player.id;
    socket.join(room.code);
  };

  const context = () => {
    const room = rooms.get(socket.data.code);
    const player = room?.players.get(socket.data.playerId);
    if (!room || !player) fail("You are not in a room.");
    room.lastActive = Date.now();
    return { room, player };
  };

  const hostContext = () => {
    const c = context();
    if (c.player.id !== c.room.hostId) fail("Only the host can do that.");
    return c;
  };

  const on = (event, handler) =>
    socket.on(event, (payload, ack) => {
      try {
        const out = handler(payload && typeof payload === "object" ? payload : {});
        reply(ack, out ?? { ok: true });
      } catch (err) {
        if (err instanceof GameError) reply(ack, { ok: false, error: err.message });
        else {
          console.error(`[${event}]`, err);
          reply(ack, { ok: false, error: "Server error. Try again." });
        }
      }
    });

  /* ---- joining ---- */

  on("createRoom", ({ name }) => {
    const clean = cleanName(name);
    if (clean.length < 2) fail("Enter a nickname (2–14 characters).");
    const host = newPlayer(clean);
    const room = newRoom(makeCode(), host);
    rooms.set(room.code, room);
    attach(room, host);
    addLog(room, `${host.name} opened the room.`);
    pushState(room);
    cue(room, "join");
    return { ok: true, code: room.code, token: host.token, playerId: host.id };
  });

  on("joinRoom", ({ code, name }) => {
    const room = rooms.get(String(code || "").toUpperCase().trim());
    if (!room) fail("Room not found. Check the code.");
    if (room.phase !== "lobby") fail("That game already started.");
    if (room.players.size >= MAX_PLAYERS) fail("The room is full.");
    const clean = cleanName(name);
    if (clean.length < 2) fail("Enter a nickname (2–14 characters).");
    if (playersOf(room).some((p) => p.name.toLowerCase() === clean.toLowerCase()))
      fail("That nickname is taken. Pick another.");

    const player = newPlayer(clean);
    room.players.set(player.id, player);
    attach(room, player);
    addLog(room, `${player.name} joined.`);
    room.lastActive = Date.now();
    pushState(room);
    cue(room, "join");
    return { ok: true, code: room.code, token: player.token, playerId: player.id };
  });

  on("rejoin", ({ code, token }) => {
    const room = rooms.get(String(code || "").toUpperCase().trim());
    const player = room && playersOf(room).find((p) => p.token === token);
    if (!room || !player) fail("Session expired.");
    attach(room, player);
    room.lastActive = Date.now();
    pushState(room);
    return { ok: true };
  });

  on("leaveRoom", () => {
    const { room, player } = context();
    if (room.phase !== "lobby" && room.phase !== "gameOver") fail("You can't leave during a game.");
    room.players.delete(player.id);
    socket.leave(room.code);
    socket.data = {};
    if (room.players.size === 0) {
      rooms.delete(room.code);
      return { ok: true };
    }
    if (room.hostId === player.id) {
      room.hostId = playersOf(room)[0].id;
      addLog(room, `${room.players.get(room.hostId).name} is now the host.`);
    }
    addLog(room, `${player.name} left.`);
    pushState(room);
    return { ok: true };
  });

  on("kick", ({ playerId }) => {
    const { room } = hostContext();
    if (room.phase !== "lobby") fail("You can only remove players in the lobby.");
    const target = room.players.get(playerId);
    if (!target || target.id === room.hostId) fail("You can't remove that player.");
    room.players.delete(target.id);
    if (target.socketId) io.to(target.socketId).emit("kicked");
    addLog(room, `${target.name} was removed.`);
    pushState(room);
  });

  on("setSettings", ({ revealOnDeath }) => {
    const { room } = hostContext();
    if (room.phase !== "lobby") fail("Settings are locked once the game starts.");
    if (typeof revealOnDeath === "boolean") room.settings.revealOnDeath = revealOnDeath;
    pushState(room);
  });

  /* ---- host flow control ---- */

  on("startGame", () => {
    const { room } = hostContext();
    if (room.phase !== "lobby") fail("The game already started.");
    startGame(room);
    pushState(room);
  });

  on("beginNight", () => {
    const { room } = hostContext();
    if (room.phase !== "reveal" && room.phase !== "voteResult") fail("Can't start the night now.");
    beginNight(room);
    pushState(room);
  });

  on("endNight", () => {
    const { room } = hostContext();
    if (room.phase !== "night") fail("It isn't night.");
    resolveNight(room);
    pushState(room);
  });

  on("startVoting", () => {
    const { room } = hostContext();
    if (room.phase !== "dawn") fail("Voting can only open after the night report.");
    startVoting(room);
    pushState(room);
  });

  on("endVoting", () => {
    const { room } = hostContext();
    if (room.phase !== "voting") fail("Voting isn't open.");
    resolveVote(room);
    pushState(room);
  });

  on("playAgain", () => {
    const { room } = hostContext();
    if (room.phase !== "gameOver") fail("The game isn't over.");
    resetToLobby(room);
    pushState(room);
  });

  /* ---- player actions ---- */

  on("ackRole", () => {
    const { room, player } = context();
    if (room.phase !== "reveal") return;
    player.seen = true;
    pushState(room);
  });

  on("nightAction", ({ target }) => {
    const { room, player } = context();
    if (room.phase !== "night") fail("It isn't night.");
    if (!player.alive) fail("You are eliminated.");
    if (room.night.actions[player.id]) fail("You already acted tonight.");

    const victim = typeof target === "string" ? room.players.get(target) : null;
    const needTarget = player.role !== "citizen";
    if (needTarget && !victim) fail("Choose a player.");
    if (victim && !victim.alive) fail("That player is already eliminated.");

    switch (player.role) {
      case "killer":
        if (victim.id === player.id) fail("You can't target yourself.");
        room.night.actions[player.id] = { target: victim.id };
        cue(room, "kill", player.id);
        break;
      case "sheikh":
        if (victim.id === player.id) fail("You can't investigate yourself.");
        room.night.actions[player.id] = { target: victim.id };
        player.investigations.push({
          round: room.round,
          targetId: victim.id,
          name: victim.name,
          isKiller: victim.role === "killer",
        });
        cue(room, "investigate", player.id);
        break;
      case "medic":
        if (victim.id === room.medicLastSaved) fail("You can't protect the same player two nights in a row.");
        room.night.actions[player.id] = { target: victim.id };
        cue(room, "save", player.id);
        break;
      default:
        // Citizens submit a decoy so every living player takes the same
        // number of steps and the timing reveals nothing.
        if (victim && victim.id === player.id) fail("Pick someone else.");
        room.night.actions[player.id] = { target: victim ? victim.id : null, decoy: true };
        cue(room, "vote", player.id);
    }

    if (aliveOf(room).every((p) => room.night.actions[p.id])) resolveNight(room);
    pushState(room);
  });

  on("vote", ({ target }) => {
    const { room, player } = context();
    if (room.phase !== "voting") fail("Voting isn't open.");
    if (!player.alive) fail("Eliminated players can't vote.");
    if (room.votes[player.id] !== undefined) fail("You already voted.");

    if (target === "skip") {
      room.votes[player.id] = "skip";
    } else {
      const victim = typeof target === "string" ? room.players.get(target) : null;
      if (!victim || !victim.alive) fail("Choose a living player.");
      if (victim.id === player.id) fail("You can't vote for yourself.");
      room.votes[player.id] = victim.id;
    }
    cue(room, "vote");
    if (aliveOf(room).every((p) => room.votes[p.id] !== undefined)) resolveVote(room);
    pushState(room);
  });

  /* ---- disconnects ---- */

  socket.on("disconnect", () => {
    const { code, playerId } = socket.data;
    const room = rooms.get(code);
    const player = room?.players.get(playerId);
    if (!room || !player || player.socketId !== socket.id) return;
    player.connected = false;
    player.socketId = null;
    pushState(room);

    // In the lobby, drop guests who never come back.
    if (room.phase === "lobby" && player.id !== room.hostId) {
      setTimeout(() => {
        const r = rooms.get(code);
        const p = r?.players.get(playerId);
        if (r && p && !p.connected && r.phase === "lobby") {
          r.players.delete(playerId);
          addLog(r, `${p.name} left.`);
          pushState(r);
        }
      }, 45_000);
    }
  });
});

// Sweep abandoned rooms.
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (now - room.lastActive > ROOM_TTL_MS) rooms.delete(code);
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Mafia server listening on :${PORT}`));
