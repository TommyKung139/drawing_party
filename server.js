// 塗鴉夜市 — 派對畫畫遊戲伺服器
// 主持人大螢幕：http://localhost:3000/host
// 玩家手機：    http://<區網IP>:3000

const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const PROMPTS = require('./prompts');

const PORT = Number(process.env.PORT) || 3000;
const MAX_GROUPS = 8;          // 最多 8 組 → 每回合最多 8 位畫家
const MAX_PLAYERS = 58;        // 8 位畫家 + 50 位觀眾
const LABELS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛'];
const VOTE_POINTS = 100;       // 每一票
const WIN_BONUS = 300;         // 該回合最高票（同票都算）
const SUBMIT_GRACE_MS = 2500;  // 倒數結束後，等手機自動交稿的緩衝
const MAX_IMAGE_CHARS = 3_000_000;

const GROUP_PRESETS = [
  { name: '第一組', color: '#ff5d6c' },
  { name: '第二組', color: '#ffa94d' },
  { name: '第三組', color: '#ffd23f' },
  { name: '第四組', color: '#5cd68a' },
  { name: '第五組', color: '#4fc3f7' },
  { name: '第六組', color: '#7b8cff' },
  { name: '第七組', color: '#c77dff' },
  { name: '第八組', color: '#ff8fc8' }
];

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6, pingTimeout: 30000, pingInterval: 10000 });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));
app.get('/api/info', (req, res) => res.json({ lanUrls: lanAddresses().map((ip) => `http://${ip}:${PORT}`) }));
app.get('/api/qr', async (req, res) => {
  try {
    const text = String(req.query.text || '').slice(0, 300);
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1, color: { dark: '#1b1236', light: '#ffffff' } });
    res.type('image/svg+xml').send(svg);
  } catch (e) {
    res.status(400).end();
  }
});

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push(a.address);
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

// ───────────────────────── 房間狀態 ─────────────────────────
const rooms = new Map();

function makeCode() {
  const L = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let c;
  do c = Array.from({ length: 4 }, () => L[Math.floor(Math.random() * L.length)]).join('');
  while (rooms.has(c));
  return c;
}

function makeGroups(n) {
  return GROUP_PRESETS.slice(0, n).map((g, i) => ({ id: i + 1, ...g, score: 0 }));
}

function createRoom(hostSocket) {
  const room = {
    code: makeCode(),
    hostToken: crypto.randomUUID(),
    hostSocketId: hostSocket.id,
    settings: { groupCount: 8, rounds: 5, drawTime: 90, voteTime: 40, customPrompts: [] },
    phase: 'lobby', // lobby | drawing | voting | reveal | final
    players: new Map(),
    joinCounter: 0,
    groups: makeGroups(8),
    round: 0,
    prompt: null,
    usedPrompts: new Set(),
    customQueue: [],
    drawers: new Map(),      // playerId -> groupId（本回合誰在畫，不對外公開）
    submissions: new Map(),  // playerId -> image
    entries: [],             // 本回合作品：{ id, label, groupId, playerId, image, votes }
    votes: new Map(),        // voterId -> entryId
    results: null,
    highlights: [],
    deadline: null,
    timer: null,
    broadcastTimer: null,
    lastActive: Date.now()
  };
  rooms.set(room.code, room);
  return room;
}

const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12);
const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

const groupById = (room, id) => room.groups.find((g) => g.id === id);
const members = (room, gid) =>
  [...room.players.values()].filter((p) => p.group === gid).sort((a, b) => a.joinOrder - b.joinOrder);
const connectedPlayers = (room) => [...room.players.values()].filter((p) => p.connected);

function pickPrompt(room) {
  while (room.customQueue.length) {
    const p = room.customQueue.shift();
    if (p) return p;
  }
  let pool = PROMPTS.filter((p) => !room.usedPrompts.has(p));
  if (!pool.length) {
    room.usedPrompts.clear();
    pool = PROMPTS;
  }
  const p = pool[Math.floor(Math.random() * pool.length)];
  room.usedPrompts.add(p);
  return p;
}

function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}

function setDeadline(room, seconds, onEnd, grace = 0) {
  clearTimer(room);
  room.deadline = Date.now() + seconds * 1000;
  room.timer = setTimeout(onEnd, seconds * 1000 + grace);
}

// ───────────────────────── 遊戲流程 ─────────────────────────
function startGame(room) {
  room.groups.forEach((g) => (g.score = 0));
  room.players.forEach((p) => (p.drawCount = 0));
  room.round = 0;
  room.highlights = [];
  room.customQueue = [...room.settings.customPrompts];
  startRound(room);
}

function startRound(room) {
  room.round += 1;
  room.prompt = pickPrompt(room);
  room.entries = [];
  room.votes = new Map();
  room.submissions = new Map();
  room.drawers = new Map();
  room.results = null;

  // 每組挑一位「畫最少次」的在線成員上場 → 全組輪流
  for (const g of room.groups) {
    const ms = members(room, g.id).filter((p) => p.connected);
    if (!ms.length) continue;
    ms.sort((a, b) => a.drawCount - b.drawCount || a.joinOrder - b.joinOrder);
    ms[0].drawCount += 1;
    room.drawers.set(ms[0].id, g.id);
  }

  room.phase = 'drawing';
  setDeadline(room, room.settings.drawTime, () => endDrawing(room), SUBMIT_GRACE_MS);
  scheduleBroadcast(room);
}

function drawingDone(room) {
  for (const [pid] of room.drawers) {
    const p = room.players.get(pid);
    if (!room.submissions.has(pid) && p && p.connected) return false;
  }
  return true;
}

function endDrawing(room) {
  if (room.phase !== 'drawing') return;
  clearTimer(room);
  const subs = shuffle([...room.submissions.entries()]);
  room.entries = subs.map(([pid, image], i) => ({
    id: crypto.randomUUID().slice(0, 8),
    label: LABELS[i],
    groupId: room.drawers.get(pid),
    playerId: pid,
    image,
    votes: 0
  }));
  if (!room.entries.length) {
    room.phase = 'reveal';
    room.results = { entries: [], empty: true };
    room.deadline = null;
    scheduleBroadcast(room);
    return;
  }
  room.phase = 'voting';
  setDeadline(room, room.settings.voteTime, () => endVoting(room));
  io.to(room.code).emit('gallery', galleryPayload(room));
  scheduleBroadcast(room);
}

function galleryPayload(room) {
  return { round: room.round, entries: room.entries.map((e) => ({ id: e.id, label: e.label, image: e.image })) };
}

function canVote(room, p) {
  return p.connected && room.entries.some((e) => e.playerId !== p.id);
}

function votingDone(room) {
  const eligible = connectedPlayers(room).filter((p) => canVote(room, p));
  return eligible.length > 0 && eligible.every((p) => room.votes.has(p.id));
}

function endVoting(room) {
  if (room.phase !== 'voting') return;
  clearTimer(room);
  room.deadline = null;
  room.entries.forEach((e) => (e.votes = 0));
  for (const [, eid] of room.votes) {
    const e = room.entries.find((x) => x.id === eid);
    if (e) e.votes += 1;
  }
  const top = Math.max(0, ...room.entries.map((e) => e.votes));
  for (const e of room.entries) {
    e.winner = top > 0 && e.votes === top;
    e.points = e.votes * VOTE_POINTS + (e.winner ? WIN_BONUS : 0);
    const g = groupById(room, e.groupId);
    if (g) g.score += e.points;
  }
  room.results = {
    entries: [...room.entries]
      .sort((a, b) => b.votes - a.votes)
      .map((e) => ({
        id: e.id,
        label: e.label,
        groupId: e.groupId,
        artist: room.players.get(e.playerId)?.name || '神秘畫家',
        votes: e.votes,
        points: e.points,
        winner: e.winner
      }))
  };
  for (const e of room.entries.filter((x) => x.winner)) {
    room.highlights.push({
      round: room.round,
      prompt: room.prompt,
      image: e.image,
      groupId: e.groupId,
      artist: room.players.get(e.playerId)?.name || '神秘畫家',
      votes: e.votes
    });
  }
  room.phase = 'reveal';
  scheduleBroadcast(room);
}

function goFinal(room) {
  clearTimer(room);
  room.deadline = null;
  room.phase = 'final';
  scheduleBroadcast(room);
}

function backToLobby(room) {
  clearTimer(room);
  room.deadline = null;
  room.phase = 'lobby';
  room.round = 0;
  room.entries = [];
  room.results = null;
  room.prompt = null;
  scheduleBroadcast(room);
}

// ───────────────────────── 畫面資料 ─────────────────────────
function progressOf(room) {
  if (room.phase === 'drawing') return { done: room.submissions.size, total: room.drawers.size };
  if (room.phase === 'voting') {
    const eligible = connectedPlayers(room).filter((p) => canVote(room, p));
    return { done: eligible.filter((p) => room.votes.has(p.id)).length, total: eligible.length };
  }
  return null;
}

function common(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    totalRounds: room.settings.rounds,
    prompt: room.prompt,
    deadline: room.deadline,
    serverNow: Date.now(),
    progress: progressOf(room),
    results: room.results,
    voteTime: room.settings.voteTime,
    drawTime: room.settings.drawTime
  };
}

function hostView(room) {
  return {
    ...common(room),
    role: 'host',
    settings: room.settings,
    groups: room.groups.map((g) => ({
      id: g.id, name: g.name, color: g.color, score: g.score,
      // 注意：大螢幕是公開的，這裡不標示誰是本回合畫家
      members: members(room, g.id).map((p) => ({ id: p.id, name: p.name, connected: p.connected }))
    })),
    unassigned: [...room.players.values()].filter((p) => !p.group).map((p) => ({ id: p.id, name: p.name, connected: p.connected })),
    playerCount: room.players.size,
    maxPlayers: MAX_PLAYERS,
    highlights: room.phase === 'final' ? [...room.highlights].sort((a, b) => b.votes - a.votes).slice(0, 4) : []
  };
}

function playerView(room, p) {
  const myEntry = room.entries.find((e) => e.playerId === p.id);
  return {
    ...common(room),
    role: 'player',
    me: { id: p.id, name: p.name, group: p.group },
    groups: room.groups.map((g) => ({
      id: g.id, name: g.name, color: g.color, score: g.score,
      count: members(room, g.id).length,
      names: members(room, g.id).map((m) => m.name)
    })),
    amDrawer: room.drawers.has(p.id) && room.phase === 'drawing',
    submitted: room.submissions.has(p.id),
    myEntryId: myEntry ? myEntry.id : null,
    myVote: room.votes.get(p.id) || null,
    canVote: room.phase === 'voting' ? canVote(room, p) : false
  };
}

function scheduleBroadcast(room) {
  if (room.broadcastTimer) return;
  room.broadcastTimer = setTimeout(() => {
    room.broadcastTimer = null;
    broadcastNow(room);
  }, 60);
}

function broadcastNow(room) {
  room.lastActive = Date.now();
  if (room.hostSocketId) io.to(room.hostSocketId).emit('state', hostView(room));
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', playerView(room, p));
  }
}

function sendCatchUp(room, socket) {
  if (room.phase === 'voting' || room.phase === 'reveal') socket.emit('gallery', galleryPayload(room));
}

// ───────────────────────── Socket 事件 ─────────────────────────
io.on('connection', (socket) => {
  const getRoom = () => rooms.get(socket.data.room);
  const asHost = (fn) => (...args) => {
    const room = getRoom();
    if (!room || socket.data.role !== 'host' || room.hostSocketId !== socket.id) return;
    fn(room, ...args);
  };

  // ── 主持人 ──
  socket.on('host:create', (_, ack) => {
    const room = createRoom(socket);
    socket.data = { room: room.code, role: 'host' };
    socket.join(room.code);
    ack && ack({ ok: true, code: room.code, token: room.hostToken });
    scheduleBroadcast(room);
  });

  socket.on('host:resume', ({ code, token } = {}, ack) => {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room || room.hostToken !== token) return ack && ack({ ok: false });
    room.hostSocketId = socket.id;
    socket.data = { room: room.code, role: 'host' };
    socket.join(room.code);
    ack && ack({ ok: true, code: room.code, token: room.hostToken });
    sendCatchUp(room, socket);
    scheduleBroadcast(room);
  });

  socket.on('host:settings', asHost((room, s = {}) => {
    if (room.phase !== 'lobby') return;
    const clamp = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : d);
    const st = room.settings;
    st.rounds = clamp(s.rounds, 1, 30, st.rounds);
    st.drawTime = clamp(s.drawTime, 20, 300, st.drawTime);
    st.voteTime = clamp(s.voteTime, 10, 120, st.voteTime);
    if (Array.isArray(s.customPrompts)) {
      st.customPrompts = s.customPrompts.map((x) => String(x).trim().slice(0, 30)).filter(Boolean).slice(0, 50);
    }
    const gc = clamp(s.groupCount, 2, MAX_GROUPS, st.groupCount);
    if (gc !== st.groupCount) {
      st.groupCount = gc;
      room.groups = makeGroups(gc);
      room.players.forEach((p) => { if (p.group && p.group > gc) p.group = null; });
    }
    scheduleBroadcast(room);
  }));

  socket.on('host:start', asHost((room) => {
    if (room.phase !== 'lobby' && room.phase !== 'final') return;
    const filled = room.groups.filter((g) => members(room, g.id).some((p) => p.connected)).length;
    if (filled < 2) return socket.emit('toast', '至少要有 2 組有人才能開始喔！');
    startGame(room);
  }));

  socket.on('host:skip', asHost((room) => {
    if (room.phase === 'drawing') {
      // 先通知畫家立刻交稿，再等一下下收件
      for (const [pid] of room.drawers) {
        const p = room.players.get(pid);
        if (p && p.socketId && !room.submissions.has(pid)) io.to(p.socketId).emit('forceSubmit');
      }
      clearTimer(room);
      room.deadline = Date.now();
      room.timer = setTimeout(() => endDrawing(room), SUBMIT_GRACE_MS);
      scheduleBroadcast(room);
    } else if (room.phase === 'voting') endVoting(room);
  }));

  socket.on('host:next', asHost((room) => {
    if (room.phase !== 'reveal') return;
    if (room.round >= room.settings.rounds) goFinal(room);
    else startRound(room);
  }));

  socket.on('host:final', asHost((room) => { if (room.phase !== 'lobby') goFinal(room); }));
  socket.on('host:lobby', asHost((room) => backToLobby(room)));

  socket.on('host:kick', asHost((room, pid) => {
    const p = room.players.get(pid);
    if (!p) return;
    if (p.socketId) io.to(p.socketId).emit('kicked');
    room.players.delete(pid);
    room.votes.delete(pid);
    if (room.phase === 'drawing' && drawingDone(room)) endDrawing(room);
    else if (room.phase === 'voting' && votingDone(room)) endVoting(room);
    scheduleBroadcast(room);
  }));

  // ── 玩家 ──
  socket.on('player:join', ({ code, name, playerId } = {}, ack) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    if (!room) return ack && ack({ ok: false, error: '找不到這個房間代碼' });
    name = cleanName(name);
    let p = playerId ? room.players.get(playerId) : null;
    // 手機重開或換分頁：用同一個暱稱接回「已斷線」的自己
    if (!p && name) p = [...room.players.values()].find((x) => x.name === name && !x.connected) || null;
    if (p) {
      p.socketId = socket.id;
      p.connected = true;
    } else {
      if (!name) return ack && ack({ ok: false, error: '請輸入暱稱' });
      if (room.players.size >= MAX_PLAYERS) return ack && ack({ ok: false, error: `房間已滿（最多 ${MAX_PLAYERS} 人）` });
      if ([...room.players.values()].some((x) => x.name === name)) return ack && ack({ ok: false, error: '這個暱稱有人用了，換一個吧' });
      p = { id: crypto.randomUUID(), name, group: null, socketId: socket.id, connected: true, joinOrder: ++room.joinCounter, drawCount: 0 };
      room.players.set(p.id, p);
    }
    socket.data = { room: room.code, role: 'player', playerId: p.id };
    socket.join(room.code);
    ack && ack({ ok: true, playerId: p.id, name: p.name, code: room.code });
    sendCatchUp(room, socket);
    scheduleBroadcast(room);
  });

  const asPlayer = (fn) => (...args) => {
    const room = getRoom();
    if (!room || socket.data.role !== 'player') return;
    const p = room.players.get(socket.data.playerId);
    if (!p || p.socketId !== socket.id) return;
    fn(room, p, ...args);
  };

  socket.on('player:group', asPlayer((room, p, gid) => {
    gid = Number(gid);
    if (!groupById(room, gid)) return;
    // 開始後就不能換組（還沒選組的人可以選）
    if (room.phase !== 'lobby' && p.group) return;
    p.group = gid;
    scheduleBroadcast(room);
  }));

  socket.on('player:submit', asPlayer((room, p, image) => {
    if (room.phase !== 'drawing' || !room.drawers.has(p.id) || room.submissions.has(p.id)) return;
    if (typeof image !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > MAX_IMAGE_CHARS) return;
    room.submissions.set(p.id, image);
    if (drawingDone(room)) endDrawing(room);
    else scheduleBroadcast(room);
  }));

  socket.on('player:vote', asPlayer((room, p, entryId) => {
    if (room.phase !== 'voting') return;
    const e = room.entries.find((x) => x.id === entryId);
    if (!e || e.playerId === p.id) return; // 自己的作品不能投
    room.votes.set(p.id, e.id);
    if (votingDone(room)) endVoting(room);
    else scheduleBroadcast(room);
  }));

  socket.on('disconnect', () => {
    const room = getRoom();
    if (!room) return;
    if (socket.data.role === 'host') {
      if (room.hostSocketId === socket.id) room.hostSocketId = null;
      return;
    }
    const p = room.players.get(socket.data.playerId);
    if (!p || p.socketId !== socket.id) return;
    p.connected = false;
    p.socketId = null;
    p.leftAt = Date.now();
    if (room.phase === 'drawing' && drawingDone(room)) endDrawing(room);
    else if (room.phase === 'voting' && votingDone(room)) endVoting(room);
    scheduleBroadcast(room);
  });
});

// 大廳裡斷線超過 2 分鐘的人自動移除；閒置 3 小時的房間清掉
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let changed = false;
    if (room.phase === 'lobby') {
      for (const p of room.players.values()) {
        if (!p.connected && now - (p.leftAt || 0) > 120000) {
          room.players.delete(p.id);
          changed = true;
        }
      }
    }
    if (changed) scheduleBroadcast(room);
    const anyone = room.hostSocketId || connectedPlayers(room).length;
    if (!anyone && now - room.lastActive > 3 * 3600 * 1000) {
      clearTimer(room);
      rooms.delete(room.code);
    }
  }
}, 30000);

server.listen(PORT, () => {
  const urls = lanAddresses().map((ip) => `http://${ip}:${PORT}`);
  console.log('\n  🏮 塗鴉夜市 開張了！\n');
  console.log(`  主持人大螢幕：http://localhost:${PORT}/host`);
  if (urls.length) console.log(`  玩家手機加入：${urls.join('  或  ')}`);
  console.log('\n  （在自己電腦跑時，手機要跟這台電腦連同一個 Wi-Fi；部署到 Render 就直接用網址）\n');
});
