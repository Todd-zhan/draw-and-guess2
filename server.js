'use strict';

/**
 * 你画我猜 · 远程联机版
 * 技术栈：Node.js 原生 HTTP + Socket.IO + 浏览器原生 Canvas
 *
 * 这个文件是服务端唯一的核心文件，主要做四件事：
 *   1. 托管 public 目录里的静态网页；
 *   2. 管理房间、玩家、回合、计分和倒计时；
 *   3. 校验所有客户端操作（例如只有当前画手才能画画）；
 *   4. 通过 Socket.IO 把状态和笔迹实时广播给同一房间内的玩家。
 *
 * 状态全部保存在内存中，因此重启服务后房间会消失；
 * 对课程项目 / 朋友局来说已经足够，生产环境再考虑数据库与 Redis。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const WORDS = require('./words');

// ---------------------------------------------------------------------------
// 基础配置：想改端口、人数、时长，优先看这里
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const CHOOSING_SECONDS = 15; // 每回合开始前，画手从 3 个词里选 1 个
const READY_SECONDS = 3; // 选好词后的准备倒计时
const REVEAL_SECONDS = 5; // 公布答案、展示得分的时间
const ROOM_CODE_LENGTH = 5;
const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O、1/I 等易混字符
const ROOM_IDLE_TTL = 30 * 60 * 1000; // 房间全员离线 30 分钟后回收

const VALID_DURATIONS = [45, 60, 90]; // 每回合可选的秒数
const VALID_ROUNDS_PER_PLAYER = [1, 2, 3]; // 每人可选的绘画次数

// 从词库自动整理分类，前台通过 /api/categories 获取
const CATEGORY_COUNTS = WORDS.reduce((result, item) => {
  result[item.category] = (result[item.category] || 0) + 1;
  return result;
}, Object.create(null));
const WORD_CATEGORIES = Object.keys(CATEGORY_COUNTS).sort((a, b) =>
  a.localeCompare(b, 'zh-CN'),
);
const VALID_CATEGORIES = new Set(['all', ...WORD_CATEGORIES]);

// 与前端工具栏保持一致。服务端只允许这些颜色 / 粗细，避免恶意数据。
const ALLOWED_COLORS = new Set([
  '#1f1d1a',
  '#e63946',
  '#f77f00',
  '#ffd166',
  '#2a9d8f',
  '#277da1',
  '#7b61ff',
  '#b56576',
]);
const ALLOWED_WIDTHS = new Set([3, 6, 10, 18]);

const MAX_STROKES_PER_ROUND = 800;
const MAX_POINTS_PER_STROKE = 6000;
const MAX_POINTS_PER_PACKET = 160;
const MAX_TOTAL_POINTS_PER_ROUND = 60000;

// ---------------------------------------------------------------------------
// 内存数据
// ---------------------------------------------------------------------------

/** @type {Map<string, object>} 房间码 -> 房间对象 */
const rooms = new Map();
/** @type {Map<string, {code: string, playerId: string}>} socket.id -> 玩家定位 */
const socketMembership = new Map();

let messageSeq = 0;

// ---------------------------------------------------------------------------
// 小型工具函数
// ---------------------------------------------------------------------------

function roomChannel(code) {
  // 给 Socket.IO 的房间名加前缀，避免和 socket.id 重名
  return `room:${code}`;
}

function countChars(text) {
  return Array.from(String(text)).length;
}

function clamp(number, min, max) {
  return Math.min(max, Math.max(min, number));
}

function normalizeGuess(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    // 忽略空格、标点、符号，所以「熊 猫」「熊猫！」都算猜中「熊猫」
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

function sanitizeName(raw) {
  return Array.from(String(raw ?? '').trim().replace(/[\u0000-\u001f\u007f]/g, ''))
    .slice(0, 12)
    .join('')
    .trim();
}

function sanitizeGuessText(raw) {
  return Array.from(String(raw ?? '').trim().replace(/[\u0000-\u001f\u007f]/g, ''))
    .slice(0, 30)
    .join('')
    .trim();
}

function sanitizeRoomCode(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

function sanitizeCategory(raw) {
  const category = String(raw ?? '').trim();
  return VALID_CATEGORIES.has(category) ? category : 'all';
}

function cleanPoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(clamp(x, 0, 1) * 10000) / 10000,
    y: Math.round(clamp(y, 0, 1) * 10000) / 10000,
  };
}

function cleanPoints(raw, limit) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  for (const item of raw.slice(0, limit)) {
    const point = cleanPoint(item);
    if (point) result.push(point);
  }
  return result;
}

function tokenMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function shuffle(array) {
  const copy = array.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function generateRoomCode() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += ROOM_CODE_ALPHABET[crypto.randomInt(ROOM_CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('无法生成空闲房间码，请稍后再试');
}

function createPlayer(name) {
  return {
    id: crypto.randomUUID(),
    token: crypto.randomBytes(24).toString('hex'),
    name,
    score: 0,
    connected: true,
    socketId: null,
    lastSeenAt: Date.now(),
    lastGuessAt: 0,
  };
}

function addMessage(room, kind, text) {
  const message = {
    id: ++messageSeq,
    kind, // system | join | guess | correct | answer | gameover
    text,
    ts: Date.now(),
  };
  room.messages.push(message);
  if (room.messages.length > 80) {
    room.messages.splice(0, room.messages.length - 80);
  }
  room.updatedAt = Date.now();
  return message;
}

function touch(room) {
  room.updatedAt = Date.now();
}

function getConnectedPlayers(room) {
  return room.players.filter((player) => player.connected);
}

function getActiveGuessers(room) {
  if (!room.round) return [];
  return room.players.filter(
    (player) => player.connected && player.id !== room.round.drawerId,
  );
}

function getContext(socket) {
  const membership = socketMembership.get(socket.id);
  if (!membership) return null;
  const room = rooms.get(membership.code);
  if (!room) return null;
  const player = room.players.find((item) => item.id === membership.playerId);
  if (!player) return null;
  return { room, player, membership };
}

function canDraw(room, player) {
  return Boolean(
    room.status === 'playing' &&
      room.round &&
      room.round.phase === 'drawing' &&
      room.round.drawerId === player.id,
  );
}

function replyError(ack, message) {
  if (typeof ack === 'function') ack({ ok: false, message });
}

function replyOk(ack, data = {}) {
  if (typeof ack === 'function') ack({ ok: true, ...data });
}

// ---------------------------------------------------------------------------
// 房间状态整理与推送
// ---------------------------------------------------------------------------

/**
 * 为“某一个玩家”生成房间快照。
 * 这里是防止偷看答案的关键：只有画手和公布答案阶段才会下发 word 字段。
 */
function buildState(room, player) {
  const round = room.round;
  const isDrawer = Boolean(round && round.drawerId === player.id);
  const revealed = Boolean(round && round.phase === 'reveal');
  const connectedPlayers = getConnectedPlayers(room);
  const canSeeWord = isDrawer || revealed;

  return {
    code: room.code,
    status: room.status,
    hostId: room.hostId,
    settings: {
      duration: room.settings.duration,
      roundsPerPlayer: room.settings.roundsPerPlayer,
      category: room.settings.category,
    },
    players: room.players.map((item) => ({
      id: item.id,
      name: item.name,
      score: item.score,
      connected: item.connected,
      isHost: item.id === room.hostId,
      guessed: Boolean(
        round && round.guessed.some((guess) => guess.playerId === item.id),
      ),
    })),
    turn:
      room.status === 'lobby'
        ? null
        : {
            index: Math.min(room.turnIndex + 1, room.totalTurns),
            total: room.totalTurns,
            drawerId: round ? round.drawerId : null,
            drawerName: round ? round.drawerName : '',
          },
    round: round
      ? {
          phase: round.phase,
          remaining: round.remaining,
          category: round.category || '',
          wordLength: round.word ? countChars(round.word) : 0,
          word: canSeeWord ? round.word : null,
          // 只有画手在选词阶段能看到三个候选词
          wordChoices:
            isDrawer && round.phase === 'choosing'
              ? round.wordChoices.map((choice) => ({
                  word: choice.word,
                  category: choice.category,
                }))
              : null,
          guessedCount: round.guessed.length,
          guessedIds: round.guessed.map((guess) => guess.playerId),
          guesserCount: room.players.filter(
            (item) => item.connected && item.id !== round.drawerId,
          ).length,
          reveal:
            revealed && round.reveal
              ? {
                  word: round.reveal.word,
                  category: round.reveal.category,
                  reason: round.reveal.reason,
                  drawerBonus: round.reveal.drawerBonus,
                  guessed: round.reveal.guessed,
                }
              : null,
        }
      : null,
    you: {
      id: player.id,
      name: player.name,
      isHost: player.id === room.hostId,
      isDrawer,
    },
    canStart:
      room.status === 'lobby' &&
      player.id === room.hostId &&
      connectedPlayers.length >= MIN_PLAYERS,
    canRestart: room.status === 'ended' && player.id === room.hostId,
    messages: room.messages.map((message) => ({ ...message })),
  };
}

function sendStateTo(player, room) {
  if (!player.connected || !player.socketId) return;
  io.to(player.socketId).emit('room:state', buildState(room, player));
}

function broadcastState(room) {
  if (!rooms.has(room.code)) return;
  for (const player of room.players) {
    sendStateTo(player, room);
  }
}

function sendCanvasHistory(socket, room) {
  // 断线重连时补发笔迹，保证刷新页面后画布还能恢复
  socket.emit('draw:history', { strokes: room.canvas });
}

// ---------------------------------------------------------------------------
// 玩家与 socket 的绑定 / 解绑
// ---------------------------------------------------------------------------

function attachSocketToPlayer(socket, room, player) {
  const oldSocketId = player.socketId;

  // 同一个玩家在另一个标签页恢复了会话：旧页面让位，避免两个 socket 同时操作
  if (oldSocketId && oldSocketId !== socket.id) {
    const oldSocket = io.sockets.sockets.get(oldSocketId);
    if (oldSocket) {
      socketMembership.delete(oldSocket.id);
      oldSocket.leave(roomChannel(room.code));
      oldSocket.emit('session:replaced');
    }
  }

  player.socketId = socket.id;
  player.connected = true;
  player.lastSeenAt = Date.now();
  socket.join(roomChannel(room.code));
  socketMembership.set(socket.id, { code: room.code, playerId: player.id });
  touch(room);
}

function ensureHost(room) {
  const current = room.players.find(
    (player) => player.id === room.hostId && player.connected,
  );
  if (current) return;

  const next = room.players.find((player) => player.connected);
  if (next) {
    room.hostId = next.id;
    addMessage(room, 'system', `${next.name} 成为了新房主`);
  }
}

function closeRoom(room, reason = '房间已关闭') {
  if (!rooms.has(room.code)) return;
  io.to(roomChannel(room.code)).emit('room:closed', { message: reason });
  io.in(roomChannel(room.code)).socketsLeave(roomChannel(room.code));

  for (const player of room.players) {
    if (player.socketId) socketMembership.delete(player.socketId);
  }
  rooms.delete(room.code);
}

function removePlayerAndNotify(socket, room, player) {
  const index = room.players.findIndex((item) => item.id === player.id);
  if (index !== -1) room.players.splice(index, 1);

  socketMembership.delete(socket.id);
  socket.leave(roomChannel(room.code));

  addMessage(room, 'system', `${player.name} 离开了房间`);
  touch(room);

  if (room.players.length === 0) {
    closeRoom(room);
    return;
  }

  ensureHost(room);
}

// ---------------------------------------------------------------------------
// 回合流程
// ---------------------------------------------------------------------------

/**
 * 根据房间选择的词库类型，抽取 3 个不重复的候选词。
 * 如果最近出现过的词太多导致不足 3 个，就清空“最近词”记录重新抽。
 */
function pickWordOptions(room, count = 3) {
  const selectedCategory = room.settings.category;
  let source =
    selectedCategory === 'all'
      ? WORDS.slice()
      : WORDS.filter((item) => item.category === selectedCategory);

  // 自定义分类词量不足时，退回全部词库，保证始终有 3 个选择
  if (source.length < count) source = WORDS.slice();

  let available = source.filter(
    (item) => !room.recentWords.includes(item.word),
  );
  if (available.length < count) {
    room.recentWords = [];
    available = source.slice();
  }

  return shuffle(available)
    .slice(0, count)
    .map((item) => ({ word: item.word, category: item.category }));
}

/**
 * 画手从 3 个候选词里选一个，进入 3 秒准备阶段。
 * auto = true 表示选词超时，由服务器自动选择。
 */
function selectWord(room, index, auto = false) {
  const round = room.round;
  if (!round || round.phase !== 'choosing') return false;

  const choice = round.wordChoices[index];
  if (!choice) return false;

  round.word = choice.word;
  round.category = choice.category;
  round.wordChoices = null;
  round.phase = 'ready';
  round.deadline = Date.now() + READY_SECONDS * 1000;
  round.remaining = READY_SECONDS;

  room.recentWords.push(choice.word);
  if (room.recentWords.length > 10) room.recentWords.shift();

  addMessage(
    room,
    'system',
    auto
      ? '画手选题超时，系统自动选好了一个词，准备开始'
      : `${round.drawerName} 选好了词，准备开始`,
  );
  touch(room);
  broadcastState(room);
  return true;
}

function checkAllGuessed(room) {
  if (
    room.status !== 'playing' ||
    !room.round ||
    room.round.phase !== 'drawing'
  ) {
    return false;
  }
  const guessers = getActiveGuessers(room);
  if (guessers.length === 0) {
    finishRound(room, 'no-guessers');
    return true;
  }
  const allGuessed = guessers.every((player) =>
    room.round.guessed.some((guess) => guess.playerId === player.id),
  );
  if (allGuessed) {
    finishRound(room, 'all-correct');
    return true;
  }
  return false;
}

/**
 * 开始当前 turnIndex 指向的回合。
 * 如果抽到的玩家已经离线，会继续往后找，保证游戏不会卡住。
 */
function beginTurn(room) {
  if (room.status !== 'playing' || !rooms.has(room.code)) return;

  // 只剩一个人时无法继续猜词，直接结束
  if (getConnectedPlayers(room).length < MIN_PLAYERS) {
    endGame(room, '在线人数不足，游戏提前结束');
    return;
  }

  while (room.turnIndex < room.totalTurns) {
    const drawerId = room.turnOrder[room.turnIndex];
    const drawer = room.players.find((player) => player.id === drawerId);
    if (drawer && drawer.connected) {
      startTurn(room, drawer);
      return;
    }

    const missingName = drawer ? drawer.name : '一位玩家';
    addMessage(room, 'system', `${missingName} 已离线，跳过该回合`);
    room.turnIndex += 1;
  }

  endGame(room);
}

function startTurn(room, drawer) {
  const choices = pickWordOptions(room, 3);

  room.round = {
    phase: 'choosing',
    drawerId: drawer.id,
    drawerName: drawer.name,
    // 选词阶段还没确定答案；三个候选词只发给画手
    word: null,
    category: null,
    wordChoices: choices,
    guessed: [],
    drawerBonus: 0,
    deadline: Date.now() + CHOOSING_SECONDS * 1000,
    remaining: CHOOSING_SECONDS,
    reveal: null,
  };

  // 每一回合都从空白画布开始
  room.canvas = [];
  room.canvasPoints = 0;
  room.turnIndexLabel = room.turnIndex + 1;

  io.to(roomChannel(room.code)).emit('draw:clear');
  addMessage(
    room,
    'system',
    `第 ${room.turnIndex + 1}/${room.totalTurns} 回合：${drawer.name} 来画，正在选词`,
  );
  broadcastState(room);
}

function beginDrawing(room) {
  if (!room.round || room.round.phase !== 'ready') return;
  room.round.phase = 'drawing';
  room.round.deadline = Date.now() + room.settings.duration * 1000;
  room.round.remaining = room.settings.duration;
  touch(room);
  broadcastState(room);

  // 理论上开局至少两人；这里兜底处理画手之外的玩家全部掉线
  checkAllGuessed(room);
}

function finishRound(room, reason) {
  const round = room.round;
  if (!round) return;

  // 选词阶段画手就离开了：没有答案可公布，直接跳过这一回合
  if (round.phase === 'choosing') {
    addMessage(room, 'system', '画手在选词时离开了，本回合跳过');
    room.round = null;
    advanceTurn(room);
    return;
  }

  if (!['ready', 'drawing'].includes(round.phase)) return;

  const remaining =
    round.phase === 'drawing'
      ? Math.max(0, Math.ceil((round.deadline - Date.now()) / 1000))
      : 0;

  let drawerBonus = round.drawerBonus || 0;
  if (reason === 'all-correct') {
    const drawer = room.players.find((player) => player.id === round.drawerId);
    if (drawer) {
      drawer.score += 10;
      drawerBonus += 10;
    }
  }

  const reasonText = {
    'all-correct': '所有人都猜中啦！',
    timeout: '时间到！',
    'drawer-left': '画手离开了，本回合结束。',
    'no-guessers': '没有可猜的玩家，本回合结束。',
  }[reason] || '本回合结束。';

  round.phase = 'reveal';
  round.remaining = REVEAL_SECONDS;
  round.deadline = Date.now() + REVEAL_SECONDS * 1000;
  round.reveal = {
    word: round.word,
    category: round.category,
    reason,
    drawerBonus,
    guessed: round.guessed.map((guess) => ({
      playerId: guess.playerId,
      name: guess.name,
      points: guess.points,
    })),
    remainingAtEnd: remaining,
  };

  addMessage(room, 'answer', `${reasonText} 答案是「${round.word}」`);
  touch(room);
  broadcastState(room);
}

function advanceTurn(room) {
  if (room.status !== 'playing') return;
  room.round = null;
  room.turnIndex += 1;
  beginTurn(room);
}

function endGame(room, message = '') {
  if (room.status !== 'playing') return;

  room.status = 'ended';
  room.round = null;
  room.turnIndex = room.totalTurns;
  room.canvas = [];
  room.canvasPoints = 0;
  io.to(roomChannel(room.code)).emit('draw:clear');

  const ranking = room.players
    .slice()
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'));
  const winner = ranking[0];
  const suffix = winner ? `「${winner.name}」以 ${winner.score} 分获胜！` : '';
  addMessage(
    room,
    'gameover',
    `${message ? `${message} ` : ''}游戏结束！${suffix}`,
  );
  touch(room);
  broadcastState(room);
}

// ---------------------------------------------------------------------------
// Socket.IO 事件
// ---------------------------------------------------------------------------

const server = http.createServer(serveStaticFile);
const io = new Server(server, {
  // 笔迹是高频小数据包，WebSocket 建立后不再走 HTTP 轮询
  maxHttpBufferSize: 1e6,
  pingInterval: 20000,
  pingTimeout: 20000,
  // 每个笔迹包只有几十字节，压缩反而增加 CPU 和延迟。
  perMessageDeflate: false,
});

io.on('connection', (socket) => {
  // 房间创建
  socket.on('room:create', (payload, ack) => {
    if (getContext(socket)) {
      replyError(ack, '你已经在一个房间里了');
      return;
    }

    const name = sanitizeName(payload && payload.name);
    if (!name) {
      replyError(ack, '请先输入昵称');
      return;
    }

    let code;
    try {
      code = generateRoomCode();
    } catch (error) {
      replyError(ack, error.message);
      return;
    }

    const player = createPlayer(name);
    const room = {
      code,
      hostId: player.id,
      status: 'lobby', // lobby | playing | ended
      settings: {
        duration: 60,
        roundsPerPlayer: 2,
        category: sanitizeCategory(payload && payload.category),
      },
      players: [player],
      messages: [],
      round: null,
      turnOrder: [],
      turnIndex: 0,
      totalTurns: 0,
      recentWords: [],
      canvas: [],
      canvasPoints: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    rooms.set(code, room);
    addMessage(room, 'join', `${name} 创建了房间`);
    attachSocketToPlayer(socket, room, player);

    replyOk(ack, { code, playerId: player.id, token: player.token });
    broadcastState(room);
  });

  // 用房间码加入
  socket.on('room:join', (payload, ack) => {
    if (getContext(socket)) {
      replyError(ack, '你已经在一个房间里了');
      return;
    }

    const code = sanitizeRoomCode(payload && payload.code);
    const name = sanitizeName(payload && payload.name);
    if (!name) {
      replyError(ack, '请先输入昵称');
      return;
    }

    const room = rooms.get(code);
    if (!room) {
      replyError(ack, '没有找到这个房间，请检查房间码');
      return;
    }
    if (room.status === 'playing') {
      replyError(ack, '游戏已经开始，等这一局结束再加入吧');
      return;
    }
    if (room.status === 'ended') {
      replyError(ack, '本局已经结束，请等房主重新开局');
      return;
    }
    if (room.players.length >= MAX_PLAYERS) {
      replyError(ack, `房间最多 ${MAX_PLAYERS} 人`);
      return;
    }
    if (
      room.players.some(
        (player) => player.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      replyError(ack, '这个昵称已经被占用了，换一个吧');
      return;
    }

    const player = createPlayer(name);
    room.players.push(player);
    addMessage(room, 'join', `${name} 加入了房间`);
    attachSocketToPlayer(socket, room, player);
    ensureHost(room);

    replyOk(ack, { code, playerId: player.id, token: player.token });
    broadcastState(room);
  });

  // 断线 / 刷新后恢复身份
  socket.on('room:resume', (payload, ack) => {
    if (getContext(socket)) {
      replyError(ack, '当前连接已经在房间里了');
      return;
    }

    const code = sanitizeRoomCode(payload && payload.code);
    const playerId = String((payload && payload.playerId) || '');
    const token = String((payload && payload.token) || '');
    const room = rooms.get(code);
    if (!room) {
      replyError(ack, '原来的房间已经不存在了');
      return;
    }

    const player = room.players.find((item) => item.id === playerId);
    if (!player || !tokenMatches(player.token, token)) {
      replyError(ack, '房间身份校验失败，请重新加入');
      return;
    }

    const wasConnected = player.connected;
    attachSocketToPlayer(socket, room, player);
    ensureHost(room);

    if (!wasConnected) {
      addMessage(room, 'system', `${player.name} 重新连接了`);
    }

    replyOk(ack, {
      code: room.code,
      playerId: player.id,
      token: player.token,
    });
    sendStateTo(player, room);
    if (room.status === 'playing') sendCanvasHistory(socket, room);
    broadcastState(room);
  });

  // 主动离开房间（与“掉线”不同，离开后不再保留席位）
  socket.on('room:leave', () => {
    const context = getContext(socket);
    if (!context) return;

    const { room, player } = context;
    const wasDrawer =
      room.round &&
      room.round.drawerId === player.id &&
      ['choosing', 'ready', 'drawing'].includes(room.round.phase);

    removePlayerAndNotify(socket, room, player);

    if (!rooms.has(room.code)) return;

    if (room.status === 'playing') {
      if (wasDrawer) {
        finishRound(room, 'drawer-left');
      } else if (room.round && room.round.phase === 'drawing') {
        checkAllGuessed(room);
      }

      // 主动离开后通常不回来了，人数不够就直接结束本局
      if (
        rooms.has(room.code) &&
        room.status === 'playing' &&
        getConnectedPlayers(room).length < MIN_PLAYERS
      ) {
        endGame(room, '有玩家离开，在线人数不足。');
        return;
      }
    }

    if (rooms.has(room.code)) broadcastState(room);
  });

  // 房主设置
  socket.on('room:settings', (payload, ack) => {
    const context = getContext(socket);
    if (!context) {
      replyError(ack, '你不在房间里');
      return;
    }
    const { room, player } = context;
    if (player.id !== room.hostId) {
      replyError(ack, '只有房主可以修改设置');
      return;
    }
    if (room.status !== 'lobby') {
      replyError(ack, '游戏开始后不能修改设置');
      return;
    }

    const duration = Number(payload && payload.duration);
    const roundsPerPlayer = Number(payload && payload.roundsPerPlayer);
    if (VALID_DURATIONS.includes(duration)) {
      room.settings.duration = duration;
    }
    if (VALID_ROUNDS_PER_PLAYER.includes(roundsPerPlayer)) {
      room.settings.roundsPerPlayer = roundsPerPlayer;
    }
    if (payload && VALID_CATEGORIES.has(payload.category)) {
      room.settings.category = payload.category;
    }
    touch(room);
    broadcastState(room);
    replyOk(ack);
  });

  // 房主开始游戏
  socket.on('room:start', (payload, ack) => {
    const context = getContext(socket);
    if (!context) {
      replyError(ack, '你不在房间里');
      return;
    }
    const { room, player } = context;
    if (player.id !== room.hostId) {
      replyError(ack, '只有房主可以开始游戏');
      return;
    }
    if (room.status !== 'lobby') {
      replyError(ack, '游戏已经开始了');
      return;
    }

    // 开始前清理掉已离线玩家，避免回合轮到“幽灵玩家”
    room.players = room.players.filter((item) => item.connected);
    if (room.players.length < MIN_PLAYERS) {
      replyError(ack, `至少需要 ${MIN_PLAYERS} 名在线玩家`);
      return;
    }

    for (const item of room.players) item.score = 0;

    room.status = 'playing';
    room.turnOrder = shuffle(room.players.map((item) => item.id));
    room.totalTurns =
      room.players.length * room.settings.roundsPerPlayer;
    room.turnIndex = 0;
    room.round = null;
    room.canvas = [];
    room.canvasPoints = 0;
    room.recentWords = [];
    room.messages = [];
    room.updatedAt = Date.now();

    addMessage(
      room,
      'system',
      `游戏开始！共 ${room.totalTurns} 回合，每人画 ${room.settings.roundsPerPlayer} 次。`,
    );
    io.to(roomChannel(room.code)).emit('draw:clear');
    replyOk(ack);
    beginTurn(room);
  });

  // 一局结束后，房主把大家带回大厅
  socket.on('room:restart', (payload, ack) => {
    const context = getContext(socket);
    if (!context) {
      replyError(ack, '你不在房间里');
      return;
    }
    const { room, player } = context;
    if (player.id !== room.hostId) {
      replyError(ack, '只有房主可以再来一局');
      return;
    }
    if (room.status !== 'ended') {
      replyError(ack, '当前不是结算状态');
      return;
    }

    room.status = 'lobby';
    room.round = null;
    room.turnOrder = [];
    room.turnIndex = 0;
    room.totalTurns = 0;
    room.canvas = [];
    room.canvasPoints = 0;
    room.messages = [];
    for (const item of room.players) {
      item.score = 0;
      item.lastGuessAt = 0;
    }
    addMessage(room, 'system', '房主开启了新一局，回到大厅等待准备。');
    io.to(roomChannel(room.code)).emit('draw:clear');
    broadcastState(room);
    replyOk(ack);
  });

  // 画手在 3 个候选词中选择一个
  socket.on('round:chooseWord', (payload, ack) => {
    const context = getContext(socket);
    if (!context) {
      replyError(ack, '你不在房间里');
      return;
    }
    const { room, player } = context;
    if (
      room.status !== 'playing' ||
      !room.round ||
      room.round.phase !== 'choosing'
    ) {
      replyError(ack, '现在不是选词阶段');
      return;
    }
    if (room.round.drawerId !== player.id) {
      replyError(ack, '只有当前画手可以选词');
      return;
    }

    const index = Number(payload && payload.index);
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= room.round.wordChoices.length
    ) {
      replyError(ack, '请选择一个有效的词');
      return;
    }

    const ok = selectWord(room, index, false);
    if (!ok) {
      replyError(ack, '选词失败，请重试');
      return;
    }
    replyOk(ack, { word: room.round.word, category: room.round.category });
  });

  // -------------------------------------------------------------------------
  // 绘画同步
  // 坐标使用 0~1 的归一化值，手机、电脑不同分辨率也能对齐。
  // -------------------------------------------------------------------------

  socket.on('draw:begin', (payload) => {
    const context = getContext(socket);
    if (!context) return;
    const { room, player } = context;
    if (!canDraw(room, player)) return;

    const strokeId = String((payload && payload.strokeId) || '');
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(strokeId)) return;
    if (room.canvas.some((stroke) => stroke.id === strokeId)) return;
    if (room.canvas.length >= MAX_STROKES_PER_ROUND) return;
    if (room.canvasPoints >= MAX_TOTAL_POINTS_PER_ROUND) return;

    const color = ALLOWED_COLORS.has(payload && payload.color)
      ? payload.color
      : '#1f1d1a';
    const width = ALLOWED_WIDTHS.has(Number(payload && payload.width))
      ? Number(payload.width)
      : 6;
    const point = cleanPoint(payload && payload.point);
    if (!point) return;

    const stroke = { id: strokeId, color, width, points: [point] };
    room.canvas.push(stroke);
    room.canvasPoints += 1;
    touch(room);

    // 发送给除画手以外的房间成员；画手本地已经即时画出来了
    socket.to(roomChannel(room.code)).emit('draw:begin', { stroke });
  });

  socket.on('draw:points', (payload) => {
    const context = getContext(socket);
    if (!context) return;
    const { room, player } = context;
    if (!canDraw(room, player)) return;

    const strokeId = String((payload && payload.strokeId) || '');
    const stroke = room.canvas.find((item) => item.id === strokeId);
    if (!stroke) return;

    const points = cleanPoints(payload && payload.points, MAX_POINTS_PER_PACKET);
    if (points.length === 0) return;
    if (stroke.points.length + points.length > MAX_POINTS_PER_STROKE) return;
    if (room.canvasPoints + points.length > MAX_TOTAL_POINTS_PER_ROUND) return;

    stroke.points.push(...points);
    room.canvasPoints += points.length;
    touch(room);

    socket.to(roomChannel(room.code)).emit('draw:points', {
      strokeId,
      points,
    });
  });

  socket.on('draw:end', (payload) => {
    const context = getContext(socket);
    if (!context) return;
    const { room, player } = context;
    if (!canDraw(room, player)) return;

    const strokeId = String((payload && payload.strokeId) || '');
    socket.to(roomChannel(room.code)).emit('draw:end', { strokeId });
  });

  socket.on('draw:undo', () => {
    const context = getContext(socket);
    if (!context) return;
    const { room, player } = context;
    if (!canDraw(room, player)) return;
    if (room.canvas.length === 0) return;

    const removed = room.canvas.pop();
    room.canvasPoints = Math.max(
      0,
      room.canvasPoints - removed.points.length,
    );
    touch(room);
    io.to(roomChannel(room.code)).emit('draw:undo', {
      strokeId: removed.id,
    });
  });

  socket.on('draw:clear', () => {
    const context = getContext(socket);
    if (!context) return;
    const { room, player } = context;
    if (!canDraw(room, player)) return;

    room.canvas = [];
    room.canvasPoints = 0;
    touch(room);
    io.to(roomChannel(room.code)).emit('draw:clear');
  });

  // -------------------------------------------------------------------------
  // 猜词
  // -------------------------------------------------------------------------

  socket.on('guess', (payload, ack) => {
    const context = getContext(socket);
    if (!context) {
      replyError(ack, '你不在房间里');
      return;
    }
    const { room, player } = context;

    if (
      room.status !== 'playing' ||
      !room.round ||
      room.round.phase !== 'drawing'
    ) {
      replyError(ack, '现在还不能猜词');
      return;
    }
    if (room.round.drawerId === player.id) {
      replyError(ack, '画手不能猜自己的词');
      return;
    }
    if (
      room.round.guessed.some((guess) => guess.playerId === player.id)
    ) {
      replyError(ack, '本回合你已经猜中啦，等下一回合吧');
      return;
    }

    const text = sanitizeGuessText(payload && payload.text);
    if (!text) {
      replyError(ack, '先输入你猜的词');
      return;
    }

    const now = Date.now();
    if (now - player.lastGuessAt < 600) {
      replyError(ack, '猜得慢一点，喘口气~');
      return;
    }
    player.lastGuessAt = now;

    if (normalizeGuess(text) === normalizeGuess(room.round.word)) {
      const remaining =
        room.round.phase === 'drawing'
          ? Math.max(
              0,
              Math.ceil((room.round.deadline - Date.now()) / 1000),
            )
          : 0;
      const speedBonus = Math.floor(remaining / 10) * 2;
      const firstBonus = room.round.guessed.length === 0 ? 5 : 0;
      const points = 10 + speedBonus + firstBonus;

      player.score += points;
      room.round.guessed.push({
        playerId: player.id,
        name: player.name,
        points,
        at: Date.now(),
      });

      // 每有一位玩家猜中，画手也获得 5 分
      const drawer = room.players.find(
        (item) => item.id === room.round.drawerId,
      );
      if (drawer) {
        drawer.score += 5;
        room.round.drawerBonus += 5;
      }

      addMessage(
        room,
        'correct',
        `🎉 ${player.name} 猜对了！+${points} 分`,
      );
      touch(room);
      replyOk(ack, { correct: true, points });

      if (!checkAllGuessed(room)) {
        broadcastState(room);
      }
      return;
    }

    addMessage(room, 'guess', `${player.name}：${text}`);
    touch(room);
    broadcastState(room);
    replyOk(ack, { correct: false });
  });

  // 掉线：保留席位，允许通过 localStorage 里的 token 重连
  socket.on('disconnect', () => {
    const membership = socketMembership.get(socket.id);
    if (!membership) return;
    socketMembership.delete(socket.id);

    const room = rooms.get(membership.code);
    if (!room) return;
    const player = room.players.find(
      (item) => item.id === membership.playerId,
    );
    if (!player || player.socketId !== socket.id) return;

    player.connected = false;
    player.socketId = null;
    player.lastSeenAt = Date.now();
    touch(room);

    if (room.status === 'playing') {
      addMessage(room, 'system', `${player.name} 掉线了，等待重连…`);
      const isDrawer = room.round && room.round.drawerId === player.id;
      if (
        isDrawer &&
        room.round &&
        ['choosing', 'ready', 'drawing'].includes(room.round.phase)
      ) {
        finishRound(room, 'drawer-left');
      } else if (room.round && room.round.phase === 'drawing') {
        // 猜词者掉线后，如果剩下的人都已经猜中，就提前结束本回合
        checkAllGuessed(room);
      }
    } else {
      addMessage(room, 'system', `${player.name} 掉线了`);
    }

    if (rooms.has(room.code)) {
      ensureHost(room);
      broadcastState(room);
    }
  });
});

// ---------------------------------------------------------------------------
// 全局时钟：驱动“准备 -> 绘画 -> 公布答案 -> 下一回合”
// ---------------------------------------------------------------------------

setInterval(() => {
  const now = Date.now();

  for (const room of rooms.values()) {
    if (room.status !== 'playing' || !room.round) continue;
    const round = room.round;
    const remaining = Math.max(
      0,
      Math.ceil((round.deadline - now) / 1000),
    );

    if (remaining !== round.remaining) {
      round.remaining = remaining;
      io.to(roomChannel(room.code)).emit('round:timer', {
        phase: round.phase,
        remaining,
      });
    }

    if (now >= round.deadline) {
      if (round.phase === 'choosing') {
        // 画手 15 秒内没有选词，服务器随机替他选一个，避免游戏卡住
        const autoIndex = crypto.randomInt(round.wordChoices.length);
        selectWord(room, autoIndex, true);
      } else if (round.phase === 'ready') {
        beginDrawing(room);
      } else if (round.phase === 'drawing') {
        finishRound(room, 'timeout');
      } else if (round.phase === 'reveal') {
        advanceTurn(room);
      }
    }
  }
}, 200).unref();

// 定期清理长时间无人的房间，避免内存一直增长
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const connected = getConnectedPlayers(room);
    if (connected.length === 0 && now - room.updatedAt > ROOM_IDLE_TTL) {
      closeRoom(room);
      continue;
    }

    // 大厅里掉线的玩家 5 分钟后移除；游戏中的离线席位保留，方便重连
    if (room.status === 'lobby' || room.status === 'ended') {
      const before = room.players.length;
      room.players = room.players.filter(
        (player) =>
          player.connected || now - player.lastSeenAt < 30 * 60 * 1000,
      );
      if (room.players.length !== before) {
        if (room.players.length === 0) {
          closeRoom(room);
        } else {
          ensureHost(room);
          broadcastState(room);
        }
      }
    }
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------------------
// 静态文件服务（不依赖 Express，减少理解成本）
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStaticFile(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (url.pathname === '/healthz') {
    const body = JSON.stringify({
      ok: true,
      rooms: rooms.size,
      players: [...rooms.values()].reduce(
        (total, room) => total + room.players.length,
        0,
      ),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  // 前台首页 / 大厅用它动态生成“词库类型”下拉框
  if (url.pathname === '/api/categories') {
    const body = JSON.stringify({
      categories: WORD_CATEGORIES.map((name) => ({
        name,
        count: CATEGORY_COUNTS[name],
      })),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, {
      'Content-Type': 'text/plain; charset=utf-8',
      Allow: 'GET, HEAD',
    });
    res.end('Method Not Allowed');
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/') pathname = '/index.html';

  const relativePath = pathname.replace(/^\/+/, '');
  const filePath = path.resolve(PUBLIC_DIR, relativePath);
  if (
    filePath !== PUBLIC_DIR &&
    !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)
  ) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(data);
    }
  });
}

// ---------------------------------------------------------------------------
// 启动服务
// ---------------------------------------------------------------------------

function getLanAddresses() {
  const addresses = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address);
      }
    }
  }
  return [...new Set(addresses)];
}

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用。`);
    console.error('可以这样换一个端口启动：');
    console.error('  Windows PowerShell: $env:PORT=3001; npm start');
    console.error('  macOS / Linux: PORT=3001 npm start\n');
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('🎨  你画我猜 · 服务已启动');
  console.log(`    本机访问：http://localhost:${PORT}`);

  if (HOST === '0.0.0.0' || HOST === '::') {
    for (const address of getLanAddresses()) {
      console.log(`    局域网访问：http://${address}:${PORT}`);
    }
  } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    console.log(`    监听地址：http://${HOST}:${PORT}`);
  }

  console.log('    公网联机：可用 cloudflared / ngrok 建临时隧道，详见 README.md');
  console.log('');
});
