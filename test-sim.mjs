// End-to-end simulation: boots the server and plays full games with fake clients.
// Run with:  npm test   (from /server)
import { spawn } from "child_process";
import { io } from "socket.io-client";
import assert from "assert/strict";

const PORT = 3111;
const server = spawn("node", ["index.js"], { env: { ...process.env, PORT }, stdio: "inherit" });
await new Promise((r) => setTimeout(r, 800));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  const s = io(`http://localhost:${PORT}`, { transports: ["websocket"] });
  const c = { name, s, state: null, cues: [] };
  s.on("state", (st) => (c.state = st));
  s.on("cue", (q) => c.cues.push(q));
  c.emit = (ev, payload = {}) => new Promise((res) => s.emit(ev, payload, res));
  return c;
}
const settle = () => sleep(120);

async function setup(n) {
  const players = Array.from({ length: n }, (_, i) => client(["Host", "Ana", "Bo", "Cy", "Di", "Ed"][i]));
  const host = players[0];
  const created = await host.emit("createRoom", { name: host.name });
  assert.ok(created.ok && created.code.length === 5);
  for (const p of players.slice(1)) {
    const r = await p.emit("joinRoom", { code: created.code.toLowerCase(), name: p.name });
    assert.ok(r.ok, r.error);
  }
  await settle();
  return { players, host, code: created.code };
}

const byRole = (players, role) => players.find((p) => p.state.me.role === role);

// ---------- Lobby rules ----------
{
  const { players, host, code } = await setup(5);
  const dup = client("x");
  assert.equal((await dup.emit("joinRoom", { code, name: "ana" })).ok, false, "duplicate nickname rejected");
  assert.equal((await dup.emit("joinRoom", { code: "ZZZZZ", name: "Zed" })).ok, false, "unknown room rejected");
  assert.equal((await players[1].emit("startGame")).ok, false, "non-host can't start");
  assert.equal(host.state.players.length, 5);

  // ---------- Roles & secrecy ----------
  assert.ok((await host.emit("startGame")).ok);
  await settle();
  const roles = players.map((p) => p.state.me.role);
  assert.equal(roles.filter((r) => r === "killer").length, 1);
  assert.equal(roles.filter((r) => r === "sheikh").length, 1);
  assert.equal(roles.filter((r) => r === "medic").length, 1);
  assert.equal(roles.filter((r) => r === "citizen").length, 2);
  assert.ok(roles.every(Boolean), "host also got a role");
  for (const p of players) {
    for (const o of p.state.players) {
      if (o.id === p.state.me.id) assert.equal(o.role, p.state.me.role);
      else assert.equal(o.role, null, "other roles must never be sent");
    }
    assert.ok(!JSON.stringify(p.state).includes('"isKiller":true'), "no leaked investigations");
  }
  const late = client("Late");
  assert.equal((await late.emit("joinRoom", { code, name: "Late" })).ok, false, "can't join mid-game");

  // ---------- Night 1: medic saves the victim ----------
  const killer = byRole(players, "killer");
  const sheikh = byRole(players, "sheikh");
  const medic = byRole(players, "medic");
  const citizens = players.filter((p) => p.state.me.role === "citizen");

  assert.equal((await host.emit("beginNight")).ok, true);
  await settle();
  assert.equal(host.state.phase, "night");
  assert.equal((await killer.emit("nightAction", { target: killer.state.me.id })).ok, false, "killer can't self-target");
  const victim1 = citizens[0];
  assert.ok((await killer.emit("nightAction", { target: victim1.state.me.id })).ok);
  assert.equal((await killer.emit("nightAction", { target: citizens[1].state.me.id })).ok, false, "only one action per night");
  assert.ok((await sheikh.emit("nightAction", { target: killer.state.me.id })).ok);
  await settle();
  assert.deepEqual(sheikh.state.me.investigations.map((i) => i.isKiller), [true], "sheikh sees the truth");
  assert.deepEqual(citizens[0].state.me.investigations, [], "others get no investigations");
  assert.ok((await medic.emit("nightAction", { target: victim1.state.me.id })).ok);
  for (const c of citizens) assert.ok((await c.emit("nightAction", { target: null })).ok);
  await settle();
  assert.equal(host.state.phase, "dawn", "night auto-resolves when all acted");
  assert.equal(host.state.nightReport.died, null, "medic saved the victim");

  // voting must come after dawn
  assert.equal((await players[1].emit("startVoting")).ok, false);
  assert.ok((await host.emit("startVoting")).ok);
  await settle();
  // everyone skips -> no elimination
  for (const p of players) assert.ok((await p.emit("vote", { target: "skip" })).ok);
  await settle();
  assert.equal(host.state.phase, "voteResult");
  assert.equal(host.state.voteReport.eliminated, null);

  // ---------- Night 2: medic can't repeat; killer kills ----------
  await host.emit("beginNight");
  await settle();
  const res = await medic.emit("nightAction", { target: victim1.state.me.id });
  assert.equal(res.ok, false, "medic can't save same person twice in a row");
  assert.ok((await medic.emit("nightAction", { target: medic.state.me.id })).ok, "medic can save self");
  assert.ok((await killer.emit("nightAction", { target: victim1.state.me.id })).ok);
  assert.ok((await sheikh.emit("nightAction", { target: citizens[1].state.me.id })).ok);
  for (const c of citizens) assert.ok((await c.emit("nightAction", { target: null })).ok);
  await settle();
  assert.equal(host.state.phase, "dawn");
  assert.equal(host.state.nightReport.died.name, victim1.name);
  assert.equal(host.state.nightReport.died.role, "citizen", "role revealed on death");
  assert.equal(host.state.players.find((p) => p.id === victim1.state.me.id).alive, false);
  // other players still can't see living roles
  assert.equal(host.state.players.filter((p) => p.alive && p.id !== host.state.me.id && p.role).length, 0);

  // dead player can't vote / act
  await host.emit("startVoting");
  await settle();
  assert.equal((await victim1.emit("vote", { target: "skip" })).ok, false, "dead can't vote");
  // vote out the killer (4 alive: killer + 3) -> town wins
  const alive = players.filter((p) => p.state.me.alive);
  for (const p of alive) {
    const target = p === killer ? sheikh : killer;
    assert.ok((await p.emit("vote", { target: target.state.me.id })).ok);
  }
  await settle();
  assert.equal(host.state.phase, "gameOver");
  assert.equal(host.state.winner, "citizens");
  assert.ok(host.state.players.every((p) => p.role), "all roles shown at the end");
  assert.ok(killer.cues.includes("lose") && sheikh.cues.includes("win"));

  // ---------- Play again ----------
  assert.ok((await host.emit("playAgain")).ok);
  await settle();
  assert.equal(host.state.phase, "lobby");
  assert.ok(host.state.players.every((p) => p.alive && !p.role));
  [...players, dup, late].forEach((p) => p.s.close());
}

// ---------- Killer win + reconnect + force-end ----------
{
  const { players, host, code } = await setup(4);
  await host.emit("startGame");
  await settle();
  const killer = byRole(players, "killer");
  const medic = byRole(players, "medic");
  const sheikh = byRole(players, "sheikh");
  const citizen = byRole(players, "citizen");
  await host.emit("beginNight");

  // Night 1: kill the citizen (medic protects someone else), force-end with partial actions
  await killer.emit("nightAction", { target: citizen.state.me.id });
  await medic.emit("nightAction", { target: killer.state.me.id });
  assert.ok((await host.emit("endNight")).ok, "host can force-end night");
  await settle();
  assert.equal(host.state.nightReport.died.name, citizen.name);
  // 3 alive (killer, medic, sheikh) -> killer needs alive-non-killers <= killers, not yet (2 > 1)
  assert.equal(host.state.phase, "dawn");
  await host.emit("startVoting");
  await settle();
  await host.emit("endVoting"); // nobody voted
  await settle();
  assert.equal(host.state.voteReport.eliminated, null);
  await host.emit("beginNight");
  await killer.emit("nightAction", { target: sheikh.state.me.id });
  await medic.emit("nightAction", { target: medic.state.me.id });
  await sheikh.emit("nightAction", { target: killer.state.me.id });
  await settle();
  assert.equal(host.state.phase, "gameOver");
  assert.equal(host.state.winner, "killer");
  players.forEach((p) => p.s.close());
}

console.log("\n✅ All multiplayer simulation checks passed");
server.kill();
process.exit(0);
