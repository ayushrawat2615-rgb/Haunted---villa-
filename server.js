const http = require('http'), fs = require('fs'), path = require('path');
const { Server } = require('socket.io');
const page = path.join(__dirname, 'index.html');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  fs.createReadStream(page).pipe(res);
});
const io = new Server(server);
const rooms = new Map();
const FLOOR_GAP = 30;
const PAIRS = [['Fuse','Fuse box'],['Rusty key','Locked chest'],['Candle','Altar'],['Gear','Old clock'],['Torn photo','Photo frame'],
  ['Doll','Cradle'],['Water jug','Fireplace'],['Crank','Winch'],['Battery','Radio'],['Skull','Shrine']];
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
function fresh(level = 1, ids = []) {
  const floors = level <= 33 ? 2 : 3, start = (ids.length || 2) * 2;
  const count = Math.round(start + (10 - start) * (level - 1) / 99);
  const rooms = [...Array(floors * 6).keys()];
  const items = shuffle([...rooms]), places = shuffle([...rooms]);
  const tasks = shuffle([...PAIRS]).slice(0, count).map(([item, station], i) => {
    if (items[i] === places[i]) { const j = (i + 1) % places.length; [places[i], places[j]] = [places[j], places[i]]; }
    return { item, station, from: items[i], to: places[i], owner: ids[i % ids.length] || null, step: 0 };
  });
  return { level, floors, tasks, open: false, won: false, over: false };
}
const newGhost = () => ({ x: 0, z: -6, ry: 0, floor: 0, tx: 0, tz: 0, chase: false, grace: 8, stay: 20 });
// which room or corridor a point is in, so the ghost cannot see through walls
function area(x, z) {
  const floor = Math.round(x / FLOOR_GAP), lx = x - floor * FLOOR_GAP;
  if (z > 9) return { floor, lx, zi: 2, side: 0, hall: true }; // the entrance hall and landings
  const zi = Math.max(0, Math.min(2, Math.floor((z + 9) / 6)));
  return { floor, lx, zi, side: Math.abs(lx) < 2 ? 0 : Math.sign(lx) };
}
function sees(g, p) {
  const a = area(g.x, g.z), b = area(p.x, p.z);
  if (a.floor !== b.floor) return false;
  if (a.hall !== b.hall) return !a.side && !b.side && Math.abs((a.hall ? a : b).lx) < 3; // through the archway
  if (a.side === b.side && (a.side === 0 || a.zi === b.zi)) return true;
  const room = a.side ? a : b, other = a.side ? b : a; // through a doorway
  return other.side === 0 && Math.abs((a.side ? p.z : g.z) - (-6 + 6 * room.zi)) < 1.5;
}
const num = (v, lim) => Number.isFinite(v) ? Math.max(-lim, Math.min(lim, v)) : 0;

function act(room, id, me) {
  const s = room.state;
  if (id === 'exit') return s.open ? 'exit' : '';
  const [kind, n] = String(id).split(':'), t = s.tasks[Number(n)];
  if (!t) return '';
  const owner = room.players.get(t.owner);
  if (owner && owner.id !== me.id && owner.lives > 0) return '';
  if (kind === 'take' && t.step === 0) { t.step = 1; return 'found the ' + t.item + '.'; }
  if (kind === 'use' && t.step === 1) {
    t.step = 2;
    s.open = s.tasks.every(x => x.step === 2);
    return s.open ? 'finished the last task. The main door is open!' : 'finished the ' + t.station + '.';
  }
  return '';
}

const INTRO = Number(process.env.INTRO_MS) || 9000;
function newCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do c = Array.from({ length: 5 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
  while (rooms.has(c));
  return c;
}
const lobby = r => io.to(r.id).emit('lobby', {
  code: r.id, size: r.size, host: r.host, unlocked: r.unlocked, level: r.level, phase: r.phase,
  names: [...r.players.values()].map(p => p.name)
});
function begin(r, level) {
  r.level = level; r.phase = 'intro'; r.state = fresh(level, [...r.players.keys()]); r.ghost = newGhost();
  for (const p of r.players.values()) Object.assign(p, { lives: 3, grace: 8, x: 0, z: 15.5, hidden: false, loud: false, revived: false, movedAt: 0 });
  io.to(r.id).emit('intro', { level, state: r.state, ms: INTRO });
  lobby(r);
  clearTimeout(r.timer);
  r.timer = setTimeout(() => { r.phase = 'play'; lobby(r); }, INTRO);
}
const ended = r => r.state.won || r.state.over;

io.on('connection', socket => {
  let room = null, me = null;
  socket.on('join', (data, reply) => {
    if (room || !data || typeof reply !== 'function') return;
    const name = String(data.name || '').trim().slice(0, 12) || 'Player';
    let r;
    if (data.create) {
      const unlocked = Math.max(1, Math.min(100, Math.floor(num(data.unlocked, 100)) || 1));
      r = { id: newCode(), size: data.size === 4 ? 4 : 2, host: socket.id, unlocked, level: 1, phase: 'lobby', players: new Map(), state: fresh(), ghost: newGhost() };
      rooms.set(r.id, r);
    } else {
      r = rooms.get(String(data.room || '').trim().toUpperCase());
      if (!r) return reply({ error: 'No room has that code. Check it and try again.' });
      if (r.phase !== 'lobby') return reply({ error: 'That game has already started.' });
      if (r.players.size >= r.size) return reply({ error: 'That room is full.' });
    }
    room = r;
    me = { id: socket.id, name, x: 0, z: 15.5, yaw: 0, torch: true, lives: 3, grace: 5 };
    const others = [...r.players.keys()];
    r.players.set(socket.id, me);
    socket.join(r.id);
    reply({ id: socket.id, others, code: r.id });
    lobby(r);
  });
  socket.on('start', level => {
    if (!room || room.host !== socket.id || room.phase !== 'lobby') return;
    if (room.players.size < room.size) return socket.emit('say', 'Waiting for more players.');
    if (!Number.isInteger(level) || level < 1 || level > room.unlocked) return;
    begin(room, level);
  });
  socket.on('pos', p => {
    if (!me || !p) return;
    if (Math.hypot(num(p.x, 70) - me.x, num(p.z, 17) - me.z) > 0.05) me.movedAt = Date.now();
    me.hidden = !!p.hidden; me.loud = !!p.loud;
    me.x = num(p.x, 70); me.z = num(p.z, 17); me.yaw = num(p.yaw, 1e6); me.torch = !!p.torch;
  });
  socket.on('act', id => {
    if (!room || room.phase !== 'play' || me.lives <= 0 || ended(room)) return;
    if (String(id).startsWith('revive:')) {
      const t = room.players.get(String(id).slice(7));
      if (!t || t.lives > 0 || t.revived || Math.hypot(t.bx - me.x, t.bz - me.z) > 2.5) return;
      Object.assign(t, { lives: 1, revived: true, grace: 6, x: t.bx, z: t.bz, hidden: false });
      io.to(room.id).emit('revived', { id: t.id, x: t.bx, z: t.bz });
      io.to(room.id).emit('say', me.name + ' revived ' + t.name + '.');
      return;
    }
    const msg = act(room, id, me);
    if (msg === 'exit') {
      room.state.won = true;
      room.unlocked = Math.max(room.unlocked, Math.min(100, room.level + 1));
      io.to(room.id).emit('state', room.state);
      lobby(room);
    } else if (msg) { io.to(room.id).emit('state', room.state); io.to(room.id).emit('say', me.name + ' ' + msg); }
  });
  socket.on('restart', () => { if (room && room.phase === 'play' && ended(room)) begin(room, room.level); });
  socket.on('next', () => {
    if (room && room.host === socket.id && room.phase === 'play' && room.state.won && room.level < 100) begin(room, room.level + 1);
  });
  socket.on('menu', () => {
    if (!room || room.host !== socket.id || !ended(room)) return;
    room.phase = 'lobby'; lobby(room);
  });
  socket.on('chat', text => {
    if (!room || typeof text !== 'string' || !text.trim()) return;
    io.to(room.id).emit('chat', { name: me.name, text: text.trim().slice(0, 120) });
  });
  // voice chat setup messages, only between players in the same room
  socket.on('signal', m => {
    if (room && m && room.players.has(m.to)) io.to(m.to).emit('signal', { from: socket.id, data: m.data });
  });
  socket.on('disconnect', () => {
    if (!room) return;
    room.players.delete(socket.id);
    socket.to(room.id).emit('left', socket.id);
    if (!room.players.size) { clearTimeout(room.timer); rooms.delete(room.id); return; }
    if (room.host === socket.id) room.host = room.players.keys().next().value;
    lobby(room);
  });
});

// the server moves the ghost, so everyone sees the same one
const DT = 1 / 15;
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.phase !== 'play') continue;
    const g = room.ghost, list = [...room.players.values()];
    const hard = (room.level - 1) / 99; // 0 at level 1, 1 at level 100
    if (!room.state.won && !room.state.over) {
      g.grace -= DT; g.stay -= DT;
      // each chapter (10 levels) gives her one more power
      const ch = Math.floor((room.level - 1) / 10);
      g.t = (g.t || 0) + DT;
      g.dark = ch >= 3 && g.t % 45 > 39;               // chapter 4: blackouts
      g.rush = Math.max(0, (g.rush || 0) - DT);
      let target = null, best = Infinity;
      const prev = g.hunt;
      for (const p of list) {
        p.grace -= DT;
        if (p.lives <= 0 || p.grace > 0 || g.grace > 0) continue;
        const d = Math.hypot(p.x - g.x, p.z - g.z);
        const sameFloor = area(p.x, p.z).floor === area(g.x, g.z).floor;
        if (p.hidden) {                                 // chapter 3: she opens the wardrobe she saw you enter
          if (ch >= 2 && prev === p.id && sameFloor && d < best) { target = p; best = d; }
          continue;
        }
        let range = p.torch ? 5 + 3 * hard : 2.2 + 1.3 * hard;
        if (ch >= 4 && Date.now() - p.movedAt < 300) range = Math.max(range, 4.5); // chapter 5: senses movement
        if (d < range && d < best && sees(g, p)) { target = p; best = d; }
      }
      if (!target && ch >= 1 && g.grace <= 0) {         // chapter 2: hears voices
        const noisy = list.find(p => p.lives > 0 && p.loud && p.grace <= 0 && area(p.x, p.z).floor === area(g.x, g.z).floor && Math.hypot(p.x - g.x, p.z - g.z) < 7 + 3 * hard);
        if (noisy) { g.tx = noisy.x; g.tz = noisy.z; g.stay = Math.max(g.stay, 6); }
      }
      if (ch >= 5 && target && target.id !== prev) g.rush = 2; // chapter 6: lunges
      g.hunt = target ? target.id : null;
      g.chase = !!target;
      if (!target && g.stay <= 0) {
        // move to a floor where somebody is, at the far end of the corridor
        const alive = list.filter(p => p.lives > 0);
        const p = alive[Math.floor(Math.random() * alive.length)];
        if (p) {
          g.floor = area(p.x, p.z).floor;
          g.x = g.tx = g.floor * FLOOR_GAP; g.z = g.tz = p.z > 0 ? -7 : 7; g.grace = 3;
        }
        g.stay = 30 - 16 * hard;
      }
      // patrol: corridor -> a doorway -> into the room -> back
      if (!target && Math.hypot(g.tx - g.x, g.tz - g.z) < 0.3) {
        const base = g.floor * FLOOR_GAP, cz = -6 + 6 * Math.floor(Math.random() * 3), here = area(g.x, g.z);
        if (here.side) { g.tx = base; g.tz = -6 + 6 * here.zi; }
        else if (Math.abs(g.x - base) < 0.5 && [-6, 0, 6].some(z => Math.abs(g.z - z) < 0.5) && Math.random() < 0.6) { g.tx = base + (Math.random() < 0.5 ? -5 : 5); g.tz = g.z; }
        else { g.tx = base; g.tz = cz; }
      }
      const tx = target ? target.x : g.tx, tz = target ? target.z : g.tz;
      const l = Math.hypot(tx - g.x, tz - g.z);
      if (l > 0) {
        const v = Math.min(l, (target ? Math.min(2.45, 1.4 + 0.8 * hard + (g.rush > 0 ? 0.3 : 0)) : 0.9 + 0.5 * hard) * DT);
        g.x += (tx - g.x) / l * v; g.z += (tz - g.z) / l * v; g.ry = Math.atan2(tx - g.x, tz - g.z);
      }
      if (target && Math.hypot(target.x - g.x, target.z - g.z) < 0.7) {
        target.lives--; target.grace = 5; target.hidden = false;
        if (target.lives <= 0) { target.bx = target.x; target.bz = target.z; }
        target.x = 0; target.z = 15.5; g.hunt = null;
        g.floor = 0; g.x = g.tx = 0; g.z = g.tz = -7; g.grace = 4; g.chase = false;
        io.to(room.id).emit('hit', { id: target.id, lives: target.lives });
      }
      if (list.length && list.every(p => p.lives <= 0)) { room.state.over = true; io.to(room.id).emit('state', room.state); }
    }
    io.to(room.id).volatile.emit('world', { ghost: g, players: list });
  }
}, DT * 1000);

const port = process.env.PORT || 3000;
server.listen(port, () => console.log('Locked Room running on http://localhost:' + port));
