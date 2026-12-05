const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const W = 1000;
const H = 600;
const GOAL_TOP = 210;
const GOAL_BOTTOM = 390;
const PLAYER_R = 18;
const BALL_R = 11;
const MATCH_SECONDS = 180;
const STADIUMS = ['classic', 'futsal', 'street', 'neon'];
const DIFFICULTIES = ['easy', 'medium', 'hard'];

const rooms = {};

function makeRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms[code] ? makeRoomCode() : code;
}

function createBall() {
  return { x: W / 2, y: H / 2, vx: 0, vy: 0, r: BALL_R, ownerId: null, fire: 0 };
}

function createGoalkeepers() {
  return {
    red: { x: 34, y: H / 2, r: 19, team: 'red', dirX: 1, dirY: 0, hitCd: 0 },
    blue: { x: W - 34, y: H / 2, r: 19, team: 'blue', dirX: -1, dirY: 0, hitCd: 0 }
  };
}

function createPlayerObj(id, name, team, number, isBot = false) {
  return {
    id, name, team, number, isBot,
    x: team === 'red' ? 260 : W - 260,
    y: H / 2, vx: 0, vy: 0,
    dirX: team === 'red' ? 1 : -1, dirY: 0,
    r: PLAYER_R, stamina: 100,
    tackleCd: 0, slideTimer: 0, dribbleCd: 0,
    skillTimer: 0, kickCd: 0, kickAnim: 0,
    animPhase: 0, botActionCd: 0,
    input: { x: 0, y: 0, sprint: false }
  };
}

function syncBot(room) {
  Object.keys(room.players).forEach(id => {
    if (room.players[id].isBot) delete room.players[id];
  });
  if (!room.aiBot) return;

  const humans = Object.values(room.players);
  const redCount = humans.filter(p => p.team === 'red').length;
  const blueCount = humans.filter(p => p.team === 'blue').length;
  const botTeam = redCount >= blueCount ? 'blue' : 'red';
  const labels = { easy: 'AI (მარტივი)', medium: 'AI (საშუალო)', hard: 'AI (რთული)' };
  room.players['AI_BOT_1'] = createPlayerObj('AI_BOT_1', labels[room.botDifficulty] || 'AI BOT', botTeam, 99, true);
}

function resetPositions(room) {
  room.ball = createBall();
  room.gks = createGoalkeepers();
  const reds = Object.values(room.players).filter(p => p.team === 'red');
  const blues = Object.values(room.players).filter(p => p.team === 'blue');

  reds.forEach((p, i) => {
    p.x = 260; p.y = H / 2 + (i - (reds.length - 1) / 2) * 90;
    p.vx = 0; p.vy = 0; p.dirX = 1; p.dirY = 0;
    p.stamina = 100; p.slideTimer = 0; p.skillTimer = 0; p.kickCd = 0;
  });
  blues.forEach((p, i) => {
    p.x = W - 260; p.y = H / 2 + (i - (blues.length - 1) / 2) * 90;
    p.vx = 0; p.vy = 0; p.dirX = -1; p.dirY = 0;
    p.stamina = 100; p.slideTimer = 0; p.skillTimer = 0; p.kickCd = 0;
  });
}

function getLobbyState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    aiGoalkeepers: room.aiGoalkeepers,
    aiBot: room.aiBot,
    stadium: room.stadium,
    started: room.started,
    players: Object.values(room.players).filter(p => !p.isBot).map(p => ({ id: p.id, name: p.name, team: p.team }))
  };
}

function collideCircle(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const dist = Math.hypot(dx, dy), minDist = a.r + b.r;
  if (dist > 0 && dist < minDist) return { hit: true, nx: dx / dist, ny: dy / dist, overlap: minDist - dist };
  return { hit: false };
}

function playRoomSfx(room, type) { io.to(room.code).emit('sfx', type); }
function sendFeedback(room, x, y, text, color) { io.to(room.code).emit('feedback', { x, y, text, color }); }

function leaveCurrentRoom(socket) {
  const code = socket.roomCode;
  if (!code) return;
  const room = rooms[code];
  socket.leave(code);
  socket.roomCode = null;
  if (!room) return;

  if (room.ball.ownerId === socket.id) room.ball.ownerId = null;
  delete room.players[socket.id];
  const remainingHumans = Object.values(room.players).filter(p => !p.isBot);
  if (remainingHumans.length === 0) delete rooms[code];
  else {
    if (room.hostId === socket.id) room.hostId = remainingHumans[0].id;
    io.to(code).emit('lobbyUpdate', getLobbyState(room));
  }
}

function performShoot(room, p, timing, aimX, aimY) {
  const b = room.ball, dx = b.x - p.x, dy = b.y - p.y, dist = Math.hypot(dx, dy);
  if (b.ownerId !== p.id && dist > p.r + b.r + 28) return;

  let nx = Number(aimX), ny = Number(aimY), aimMag = Math.hypot(nx, ny);
  if (aimMag > 0.1) { nx /= aimMag; ny /= aimMag; }
  else { nx = dist > 1 ? dx / dist : p.dirX; ny = dist > 1 ? dy / dist : p.dirY; }

  p.dirX = nx; p.dirY = ny; p.kickAnim = 0.22; p.kickCd = 0.28; b.ownerId = null;

  let pressure = 0;
  Object.values(room.players).forEach(other => {
    if (other.team !== p.team && Math.hypot(other.x - p.x, other.y - p.y) < 62) pressure = 0.12;
  });

  const t = Math.max(0, Math.min(1, Number(timing) || 0.5));
  let speed = 11, spread = 0;

  if (t >= 0.62 && t <= 0.80) {
    speed = 18.8; spread = 0; b.fire = 0.9;
    playRoomSfx(room, 'perfect');
    sendFeedback(room, p.x, p.y - 36, 'PERFECT! ⚡', '#4ade80');
  } else if (t < 0.62) {
    speed = 8.2 + (t / 0.62) * 5.2; spread = (Math.random() - 0.5) * (0.14 + pressure); b.fire = 0;
    playRoomSfx(room, 'kick');
    sendFeedback(room, p.x, p.y - 36, 'TOO EARLY', '#fbbf24');
  } else {
    speed = 14.5; spread = (Math.random() - 0.5) * (0.48 + pressure); b.fire = 0;
    playRoomSfx(room, 'kick');
    sendFeedback(room, p.x, p.y - 36, 'TOO LATE', '#f87171');
  }

  const angle = Math.atan2(ny, nx) + spread;
  b.vx = Math.cos(angle) * speed + p.vx * 0.2;
  b.vy = Math.sin(angle) * speed + p.vy * 0.2;
}

function performPass(room, p, aimX, aimY) {
  const b = room.ball, dx = b.x - p.x, dy = b.y - p.y, dist = Math.hypot(dx, dy);
  if (b.ownerId !== p.id && dist > p.r + b.r + 30) return;

  let targetX = Number(aimX) || p.dirX, targetY = Number(aimY) || p.dirY;
  const aimMag = Math.hypot(targetX, targetY);
  if (aimMag > 0.1) { targetX /= aimMag; targetY /= aimMag; }

  let bestScore = -Infinity;
  Object.values(room.players).forEach(mate => {
    if (mate.id !== p.id && mate.team === p.team) {
      const mdx = mate.x - p.x, mdy = mate.y - p.y, d = Math.hypot(mdx, mdy);
      if (d > 20 && d < 520) {
        const dot = (mdx / d) * targetX + (mdy / d) * targetY;
        if (dot > 0.35 && dot - d * 0.001 > bestScore) { bestScore = dot - d * 0.001; targetX = mdx / d; targetY = mdy / d; }
      }
    }
  });

  p.dirX = targetX; p.dirY = targetY; p.kickAnim = 0.18; p.kickCd = 0.24;
  b.ownerId = null; b.fire = 0; b.vx = targetX * 12.2; b.vy = targetY * 12.2;
  playRoomSfx(room, 'pass');
}

function performBlockSlide(room, p) {
  if (p.tackleCd > 0) return;
  p.tackleCd = 1.25; p.slideTimer = 0.34;
  p.vx = p.dirX * 11.8; p.vy = p.dirY * 11.8;
  playRoomSfx(room, 'tackle');

  const b = room.ball;
  if (Math.hypot(b.x - p.x, b.y - p.y) <= p.r + b.r + 38) {
    if (b.ownerId && b.ownerId !== p.id && room.players[b.ownerId]) room.players[b.ownerId].kickCd = 0.65;
    b.ownerId = null; b.fire = 0; b.vx = p.dirX * 11.5; b.vy = p.dirY * 11.5;
    playRoomSfx(room, 'save');
    sendFeedback(room, p.x, p.y - 34, 'BLOCK! 🛡️', '#38bdf8');
  }
}

function performDribbleSkill(room, p) {
  if (p.dribbleCd > 0 || p.stamina < 12) return;
  p.dribbleCd = 1.65; p.skillTimer = 0.32; p.stamina = Math.max(0, p.stamina - 14);
  const side = Math.random() < 0.5 ? 1 : -1;
  p.vx = (p.dirX * 0.9 - p.dirY * side * 0.45) * 9.5;
  p.vy = (p.dirY * 0.9 + p.dirX * side * 0.45) * 9.5;

  const b = room.ball;
  if (b.ownerId === p.id || Math.hypot(b.x - p.x, b.y - p.y) < p.r + b.r + 24) {
    b.ownerId = p.id;
    sendFeedback(room, p.x, p.y - 34, 'SKILL! 💨', '#facc15');
  }
  playRoomSfx(room, 'dribble');
}

io.on('connection', (socket) => {
  socket.on('startSinglePlayer', ({ name, difficulty, stadium }) => {
    leaveCurrentRoom(socket);
    const code = makeRoomCode();
    const cleanName = (name || 'Player').trim().slice(0, 14) || 'Player';
    const diff = DIFFICULTIES.includes(difficulty) ? difficulty : 'medium';
    const stad = STADIUMS.includes(stadium) ? stadium : 'classic';

    rooms[code] = {
      code, hostId: socket.id, isSinglePlayer: true, started: true,
      aiGoalkeepers: true, aiBot: true, botDifficulty: diff, stadium: stad,
      players: {}, ball: createBall(), gks: createGoalkeepers(),
      score: { red: 0, blue: 0 }, timeLeft: MATCH_SECONDS, goalPause: 0,
      lastGoalText: '', finished: false, wallSfxCd: 0, postSfxCd: 0
    };

    rooms[code].players[socket.id] = createPlayerObj(socket.id, cleanName, 'red', 10, false);
    syncBot(rooms[code]);
    resetPositions(rooms[code]);

    socket.join(code);
    socket.roomCode = code;
    socket.emit('gameStarted');
    playRoomSfx(rooms[code], 'whistle');
  });

  socket.on('createRoom', ({ name }) => {
    leaveCurrentRoom(socket);
    const code = makeRoomCode();
    const cleanName = (name || 'Player').trim().slice(0, 14) || 'Player';
    rooms[code] = {
      code, hostId: socket.id, isSinglePlayer: false, started: false,
      aiGoalkeepers: true, aiBot: false, botDifficulty: 'medium', stadium: 'classic',
      players: {}, ball: createBall(), gks: createGoalkeepers(),
      score: { red: 0, blue: 0 }, timeLeft: MATCH_SECONDS, goalPause: 0,
      lastGoalText: '', finished: false, wallSfxCd: 0, postSfxCd: 0
    };
    rooms[code].players[socket.id] = createPlayerObj(socket.id, cleanName, 'red', 10, false);
    socket.join(code);
    socket.roomCode = code;
    socket.emit('roomJoined', getLobbyState(rooms[code]));
  });

  socket.on('joinRoom', ({ code, name }) => {
    const roomCode = (code || '').trim().toUpperCase();
    const room = rooms[roomCode];
    if (!room || room.isSinglePlayer) return socket.emit('errorMsg', 'ოთახი ვერ მოიძებნა!');
    const humanCount = Object.values(room.players).filter(p => !p.isBot).length;
    if (humanCount >= 6) return socket.emit('errorMsg', 'ოთახი სავსეა (მაქს. 3v3)!');

    leaveCurrentRoom(socket);
    const cleanName = (name || 'Player').trim().slice(0, 14) || 'Player';
    const humans = Object.values(room.players).filter(p => !p.isBot);
    const redCount = humans.filter(p => p.team === 'red').length;
    const blueCount = humans.filter(p => p.team === 'blue').length;
    const team = redCount <= blueCount ? 'red' : 'blue';
    const num = [7, 9, 11, 8, 4, 21][humanCount % 6];

    room.players[socket.id] = createPlayerObj(socket.id, cleanName, team, num, false);
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.emit('roomJoined', getLobbyState(room));
    io.to(roomCode).emit('lobbyUpdate', getLobbyState(room));
    if (room.started) socket.emit('gameStarted');
  });

  socket.on('leaveRoom', () => leaveCurrentRoom(socket));

  socket.on('switchTeam', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.started) return;
    const p = room.players[socket.id];
    if (!p) return;
    const target = p.team === 'red' ? 'blue' : 'red';
    const count = Object.values(room.players).filter(pl => !pl.isBot && pl.team === target).length;
    if (count < 3) { p.team = target; io.to(room.code).emit('lobbyUpdate', getLobbyState(room)); }
  });

  socket.on('toggleGK', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id || room.started) return;
    room.aiGoalkeepers = !room.aiGoalkeepers;
    io.to(room.code).emit('lobbyUpdate', getLobbyState(room));
  });

  socket.on('toggleBot', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id || room.started) return;
    room.aiBot = !room.aiBot;
    io.to(room.code).emit('lobbyUpdate', getLobbyState(room));
  });

  socket.on('setStadium', (stadium) => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id || room.started || !STADIUMS.includes(stadium)) return;
    room.stadium = stadium;
    io.to(room.code).emit('lobbyUpdate', getLobbyState(room));
  });

  socket.on('startGame', () => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id) return;
    syncBot(room);
    room.started = true; room.finished = false;
    room.score = { red: 0, blue: 0 }; room.timeLeft = MATCH_SECONDS;
    room.goalPause = 0; room.lastGoalText = '';
    resetPositions(room);
    io.to(room.code).emit('gameStarted');
    playRoomSfx(room, 'whistle');
  });

  socket.on('input', (input) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.players[socket.id]) return;
    room.players[socket.id].input = {
      x: Math.max(-1, Math.min(1, Number(input.x) || 0)),
      y: Math.max(-1, Math.min(1, Number(input.y) || 0)),
      sprint: Boolean(input.sprint)
    };
  });

  socket.on('action', ({ type, timing, aimX, aimY }) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.finished || room.goalPause > 0) return;
    const p = room.players[socket.id];
    if (!p) return;
    if (type === 'shoot') performShoot(room, p, timing, aimX, aimY);
    if (type === 'pass') performPass(room, p, aimX, aimY);
    if (type === 'block') performBlockSlide(room, p);
    if (type === 'dribble') performDribbleSkill(room, p);
  });

  socket.on('disconnect', () => leaveCurrentRoom(socket));
});

const DT = 1 / 60;
setInterval(() => {
  Object.values(rooms).forEach(room => {
    if (!room.started) return;
    if (room.wallSfxCd > 0) room.wallSfxCd -= DT;
    if (room.postSfxCd > 0) room.postSfxCd -= DT;
    if (room.ball.fire > 0) room.ball.fire = Math.max(0, room.ball.fire - DT);

    if (!room.finished) {
      if (room.goalPause > 0) {
        room.goalPause -= DT;
        if (room.goalPause <= 0) { room.lastGoalText = ''; resetPositions(room); playRoomSfx(room, 'whistle'); }
      } else {
        room.timeLeft = Math.max(0, room.timeLeft - DT);
        if (room.timeLeft <= 0 && room.score.red !== room.score.blue) {
          room.finished = true;
          playRoomSfx(room, 'whistle');
          io.to(room.code).emit('confetti', { team: room.score.red > room.score.blue ? 'red' : 'blue', big: true });
        } else {
          updateBotAI(room);
          updatePhysics(room);
        }
      }
    }

    io.to(room.code).emit('state', {
      players: Object.values(room.players).map(p => ({
        id: p.id, name: p.name, team: p.team, number: p.number, isBot: p.isBot,
        x: p.x, y: p.y, vx: p.vx, vy: p.vy, dirX: p.dirX, dirY: p.dirY,
        stamina: p.stamina, slideTimer: p.slideTimer, skillTimer: p.skillTimer,
        kickAnim: p.kickAnim, animPhase: p.animPhase
      })),
      ball: { x: room.ball.x, y: room.ball.y, vx: room.ball.vx, vy: room.ball.vy, r: room.ball.r, ownerId: room.ball.ownerId, fire: room.ball.fire },
      gks: room.aiGoalkeepers ? room.gks : null,
      stadium: room.stadium,
      score: room.score,
      timeLeft: Math.ceil(room.timeLeft),
      lastGoalText: room.lastGoalText,
      finished: room.finished,
      hostId: room.hostId
    });
  });
}, 1000 / 60);

function updateBotAI(room) {
  const b = room.ball, diff = room.botDifficulty || 'medium';
  const cfg = {
    easy:   { speedScale: 0.72, canSprint: false, canSkill: false, shootDist: 250, minT: 0.35, maxT: 0.65, cd: 1.9 },
    medium: { speedScale: 0.92, canSprint: true,  canSkill: true,  shootDist: 310, minT: 0.54, maxT: 0.79, cd: 1.4 },
    hard:   { speedScale: 1.05, canSprint: true,  canSkill: true,  shootDist: 360, minT: 0.63, maxT: 0.79, cd: 1.05 }
  }[diff];

  Object.values(room.players).forEach(bot => {
    if (!bot.isBot) return;
    if (bot.botActionCd > 0) bot.botActionCd -= DT;
    const goalX = bot.team === 'red' ? W - 15 : 15, goalY = H / 2;

    if (b.ownerId === bot.id) {
      const gx = goalX - bot.x, gy = goalY - bot.y, gDist = Math.hypot(gx, gy) || 1;
      bot.input = { x: (gx / gDist) * cfg.speedScale, y: (gy / gDist) * cfg.speedScale, sprint: cfg.canSprint && gDist > 240 };
      if (cfg.canSkill && bot.dribbleCd <= 0) {
        const threat = Object.values(room.players).some(opp => opp.team !== bot.team && Math.hypot(opp.x - bot.x, opp.y - bot.y) < 88);
        if (threat) performDribbleSkill(room, bot);
      }
      if (gDist < cfg.shootDist && bot.botActionCd <= 0) {
        bot.botActionCd = cfg.cd;
        const corner = Math.random() < 0.5 ? GOAL_TOP + 34 : GOAL_BOTTOM - 34;
        const shotY = diff === 'easy' ? goalY + (Math.random() - 0.5) * 140 : corner;
        performShoot(room, bot, cfg.minT + Math.random() * (cfg.maxT - cfg.minT), goalX - bot.x, shotY - bot.y);
      }
    } else {
      const dx = b.x - bot.x, dy = b.y - bot.y, dist = Math.hypot(dx, dy) || 1;
      bot.input = { x: (dx / dist) * cfg.speedScale, y: (dy / dist) * cfg.speedScale, sprint: cfg.canSprint && dist > 150 };
      if (b.ownerId && dist < 70 && bot.tackleCd <= 0 && bot.botActionCd <= 0) {
        bot.botActionCd = cfg.cd + 0.3;
        performBlockSlide(room, bot);
      }
    }
  });
}

function updatePhysics(room) {
  const players = Object.values(room.players), b = room.ball;
  players.forEach(p => {
    if (p.tackleCd > 0) p.tackleCd = Math.max(0, p.tackleCd - DT);
    if (p.dribbleCd > 0) p.dribbleCd = Math.max(0, p.dribbleCd - DT);
    if (p.slideTimer > 0) p.slideTimer = Math.max(0, p.slideTimer - DT);
    if (p.skillTimer > 0) p.skillTimer = Math.max(0, p.skillTimer - DT);
    if (p.kickCd > 0) p.kickCd = Math.max(0, p.kickCd - DT);
    if (p.kickAnim > 0) p.kickAnim = Math.max(0, p.kickAnim - DT);

    if (p.slideTimer > 0) { p.vx *= 0.91; p.vy *= 0.91; }
    else if (p.skillTimer > 0) { p.vx *= 0.93; p.vy *= 0.93; }
    else {
      let mx = p.input.x, my = p.input.y, mag = Math.hypot(mx, my);
      if (mag > 0.05) { mx /= Math.max(1, mag); my /= Math.max(1, mag); p.dirX = mx; p.dirY = my; }
      const dribblingSlow = b.ownerId === p.id ? 0.92 : 1.0;
      let speed = 4.3 * dribblingSlow;
      if (p.input.sprint && mag > 0.1 && p.stamina > 2) { speed = 6.2 * dribblingSlow; p.stamina = Math.max(0, p.stamina - 30 * DT); }
      else p.stamina = Math.min(100, p.stamina + 21 * DT);
      p.vx = p.vx * 0.78 + mx * speed * 0.28;
      p.vy = p.vy * 0.78 + my * speed * 0.28;
    }
    p.x = Math.max(p.r, Math.min(W - p.r, p.x + p.vx));
    p.y = Math.max(p.r, Math.min(H - p.r, p.y + p.vy));
    const moveSpd = Math.hypot(p.vx, p.vy);
    if (moveSpd > 0.35 && p.slideTimer <= 0) p.animPhase += moveSpd * 0.09;
  });

  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      const a = players[i], cPl = players[j], c = collideCircle(a, cPl);
      if (c.hit) {
        a.x -= c.nx * c.overlap * 0.5; a.y -= c.ny * c.overlap * 0.5;
        cPl.x += c.nx * c.overlap * 0.5; cPl.y += c.ny * c.overlap * 0.5;
        if (a.team !== cPl.team) {
          if (b.ownerId === a.id && (cPl.slideTimer > 0 || (a.skillTimer <= 0 && cPl.kickCd <= 0))) { a.kickCd = 0.55; b.ownerId = cPl.id; playRoomSfx(room, 'dribble'); }
          else if (b.ownerId === cPl.id && (a.slideTimer > 0 || (cPl.skillTimer <= 0 && a.kickCd <= 0))) { cPl.kickCd = 0.55; b.ownerId = a.id; playRoomSfx(room, 'dribble'); }
        }
      }
    }
  }

  const owner = b.ownerId ? room.players[b.ownerId] : null;
  if (owner) {
    const strideBob = Math.sin(owner.animPhase) * 2.5;
    const targetX = owner.x + owner.dirX * (owner.r + b.r - 1 + strideBob);
    const targetY = owner.y + owner.dirY * (owner.r + b.r - 1 + strideBob);
    b.vx = (targetX - b.x) * 0.55 + owner.vx * 0.35;
    b.vy = (targetY - b.y) * 0.55 + owner.vy * 0.35;
    b.x += b.vx; b.y += b.vy;
  } else {
    b.x += b.vx; b.y += b.vy; b.vx *= 0.985; b.vy *= 0.985;
    if (Math.hypot(b.vx, b.vy) < 0.08) { b.vx = 0; b.vy = 0; }
    players.forEach(p => {
      const hitRadiusBonus = p.slideTimer > 0 ? 12 : 3;
      if (Math.hypot(b.x - p.x, b.y - p.y) < p.r + b.r + hitRadiusBonus) {
        const ballSpd = Math.hypot(b.vx, b.vy);
        if (p.slideTimer > 0 && ballSpd > 6) {
          b.vx = -b.vx * 0.55 + p.dirX * 5; b.vy = -b.vy * 0.55 + p.dirY * 5; b.fire = 0;
          playRoomSfx(room, 'save'); sendFeedback(room, p.x, p.y - 34, 'BLOCK! 🛡️', '#38bdf8');
        } else if (p.kickCd <= 0 && ballSpd < 12.5) { b.ownerId = p.id; b.fire = 0; }
        else {
          const c = collideCircle(p, b);
          if (c.hit) { b.x += c.nx * c.overlap; b.y += c.ny * c.overlap; b.vx = b.vx * 0.45 + p.vx * 1.1 + c.nx * 2; b.vy = b.vy * 0.45 + p.vy * 1.1 + c.ny * 2; }
        }
      }
    });
  }

  if (room.aiGoalkeepers) {
    ['red', 'blue'].forEach(side => {
      const gk = room.gks[side];
      if (gk.hitCd > 0) gk.hitCd -= DT;
      const targetY = Math.max(GOAL_TOP + 22, Math.min(GOAL_BOTTOM - 22, b.y));
      gk.y += Math.sign(targetY - gk.y) * Math.min(Math.abs(targetY - gk.y), 3.6);
      const c = collideCircle(gk, b);
      if (c.hit) {
        b.ownerId = null; b.fire = 0; b.x += c.nx * c.overlap; b.y += c.ny * c.overlap;
        b.vx = (side === 'red' ? 1 : -1) * 10.5 + c.nx * 3;
        b.vy = c.ny * 6 + (Math.random() - 0.5) * 3;
        if (gk.hitCd <= 0) { gk.hitCd = 0.28; playRoomSfx(room, 'save'); sendFeedback(room, gk.x, gk.y - 30, 'SAVE! 🧤', '#facc15'); }
      }
    });
  }

  [{ x: 0, y: GOAL_TOP, r: 8 }, { x: 0, y: GOAL_BOTTOM, r: 8 }, { x: W, y: GOAL_TOP, r: 8 }, { x: W, y: GOAL_BOTTOM, r: 8 }].forEach(post => {
    const c = collideCircle(post, b);
    if (c.hit) {
      b.ownerId = null; b.x += c.nx * c.overlap; b.y += c.ny * c.overlap;
      const dot = b.vx * c.nx + b.vy * c.ny;
      b.vx = (b.vx - 2 * dot * c.nx) * 0.85; b.vy = (b.vy - 2 * dot * c.ny) * 0.85;
      if (room.postSfxCd <= 0) { room.postSfxCd = 0.18; playRoomSfx(room, 'post'); }
    }
  });

  if (b.y < b.r) { if (Math.abs(b.vy) > 2.2 && room.wallSfxCd <= 0) { room.wallSfxCd = 0.12; playRoomSfx(room, 'wall'); } b.y = b.r; b.vy = Math.abs(b.vy) * 0.82; }
  if (b.y > H - b.r) { if (Math.abs(b.vy) > 2.2 && room.wallSfxCd <= 0) { room.wallSfxCd = 0.12; playRoomSfx(room, 'wall'); } b.y = H - b.r; b.vy = -Math.abs(b.vy) * 0.82; }

  const inGoalY = b.y > GOAL_TOP + 4 && b.y < GOAL_BOTTOM - 4;
  if (b.x < b.r) {
    if (inGoalY) {
      b.ownerId = null; room.score.blue++; room.lastGoalText = '⚽ გოლი! ლურჯებმა გაიტანეს!'; room.goalPause = 2.2;
      playRoomSfx(room, 'goal'); io.to(room.code).emit('confetti', { team: 'blue', side: 'left', big: room.timeLeft <= 0 });
      if (room.timeLeft <= 0) room.finished = true;
    } else { if (Math.abs(b.vx) > 2.2 && room.wallSfxCd <= 0) { room.wallSfxCd = 0.12; playRoomSfx(room, 'wall'); } b.x = b.r; b.vx = Math.abs(b.vx) * 0.82; }
  } else if (b.x > W - b.r) {
    if (inGoalY) {
      b.ownerId = null; room.score.red++; room.lastGoalText = '⚽ გოლი! წითლებმა გაიტანეს!'; room.goalPause = 2.2;
      playRoomSfx(room, 'goal'); io.to(room.code).emit('confetti', { team: 'red', side: 'right', big: room.timeLeft <= 0 });
      if (room.timeLeft <= 0) room.finished = true;
    } else { if (Math.abs(b.vx) > 2.2 && room.wallSfxCd <= 0) { room.wallSfxCd = 0.12; playRoomSfx(room, 'wall'); } b.x = W - b.r; b.vx = -Math.abs(b.vx) * 0.82; }
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`⚽ Mini Football Online 2.2 გაშვებულია: http://localhost:${PORT}`);
});
