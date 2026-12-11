'use strict';

/**
 * 你画我猜 · 浏览器端
 *
 * 主要分成四块：
 *   1. 页面切换 / 大厅 / 结算等普通 DOM 交互；
 *   2. Socket.IO 的连接、房间事件、断线重连；
 *   3. Canvas 的本地绘制（鼠标 / 触摸统一用 Pointer Events）；
 *   4. 把服务端广播过来的笔迹增量画到远端画布上。
 *
 * 画布坐标统一使用 0~1 的“归一化坐标”，这样手机和电脑分辨率不同也能对齐。
 */

(() => {
  const SESSION_KEY = 'draw-and-guess.session.v1';
  const NAME_KEY = 'draw-and-guess.name';
  const RESUME_TIMEOUT_MS = 8000;

  const COLORS = [
    '#1f1d1a',
    '#e63946',
    '#f77f00',
    '#ffd166',
    '#2a9d8f',
    '#277da1',
    '#7b61ff',
    '#b56576',
  ];
  const SIZES = [
    { value: 3, label: '细' },
    { value: 6, label: '中' },
    { value: 10, label: '粗' },
    { value: 18, label: '超粗' },
  ];
  // 接口不可用时至少还能显示这些分类；服务端新增分类后会自动同步
  const FALLBACK_CATEGORIES = [
    '动物',
    '食物',
    '自然',
    '物品',
    '交通',
    '运动',
    '职业',
    '动作',
    '建筑',
    '节日',
    '幻想',
  ];

  const $ = (id) => document.getElementById(id);

  // -------------------------------------------------------------------------
  // DOM 引用
  // -------------------------------------------------------------------------

  const dom = {
    body: document.body,
    screens: [...document.querySelectorAll('.screen')],
    connectionBanner: $('connectionBanner'),
    toast: $('toast'),

    homeStatusDot: $('homeStatusDot'),
    homeStatusText: $('homeStatusText'),
    tabCreate: $('tabCreate'),
    tabJoin: $('tabJoin'),
    homeForm: $('homeForm'),
    nameInput: $('nameInput'),
    joinCodeField: $('joinCodeField'),
    codeInput: $('codeInput'),
    categoryField: $('categoryField'),
    categorySelect: $('categorySelect'),
    primaryBtn: $('primaryBtn'),
    primaryBtnText: $('primaryBtnText'),
    formHint: $('formHint'),

    lobbyCode: $('lobbyCode'),
    lobbyOnline: $('lobbyOnline'),
    lobbyPlayerCount: $('lobbyPlayerCount'),
    lobbyWaiting: $('lobbyWaiting'),
    lobbyPlayers: $('lobbyPlayers'),
    copyCodeBtn: $('copyCodeBtn'),
    copyLinkBtn: $('copyLinkBtn'),
    lobbyLeaveBtn: $('lobbyLeaveBtn'),
    settingDuration: $('settingDuration'),
    settingRounds: $('settingRounds'),
    settingCategory: $('settingCategory'),
    startBtn: $('startBtn'),
    startHint: $('startHint'),
    hostOnlyHint: $('hostOnlyHint'),

    gameCode: $('gameCode'),
    turnNow: $('turnNow'),
    turnTotal: $('turnTotal'),
    timerBadge: $('timerBadge'),
    timerValue: $('timerValue'),
    timerUnit: $('timerUnit'),
    gameLeaveBtn: $('gameLeaveBtn'),
    drawerPrompt: $('drawerPrompt'),
    guesserPrompt: $('guesserPrompt'),
    drawerWord: $('drawerWord'),
    drawerCategory: $('drawerCategory'),
    guesserHint: $('guesserHint'),
    guessedCount: $('guessedCount'),
    guesserTotal: $('guesserTotal'),
    boardShell: $('boardShell'),
    board: $('board'),
    boardEmpty: $('boardEmpty'),
    boardOverlay: $('boardOverlay'),
    overlayKicker: $('overlayKicker'),
    overlayTitle: $('overlayTitle'),
    overlayText: $('overlayText'),
    overlayList: $('overlayList'),
    overlayCountdown: $('overlayCountdown'),
    drawerTools: $('drawerTools'),
    colorSwatches: $('colorSwatches'),
    sizeButtons: $('sizeButtons'),
    undoBtn: $('undoBtn'),
    clearBtn: $('clearBtn'),
    guessForm: $('guessForm'),
    guessInput: $('guessInput'),
    guessBtn: $('guessBtn'),
    onlineCount: $('onlineCount'),
    scoreList: $('scoreList'),
    chatLog: $('chatLog'),

    endTitle: $('endTitle'),
    endSubtitle: $('endSubtitle'),
    podium: $('podium'),
    fullRanking: $('fullRanking'),
    restartBtn: $('restartBtn'),
    endLeaveBtn: $('endLeaveBtn'),
    restartHint: $('restartHint'),
  };

  // -------------------------------------------------------------------------
  // 应用状态
  // -------------------------------------------------------------------------

  let socket = null;
  let room = null; // 最新一份服务端房间快照
  let session = loadSession();
  let currentScreen = 'home';
  let homeMode = 'create';
  let resuming = false;
  let resumeTimer = 0;
  let ignoreStatesUntil = 0;
  let ignoredRoomCode = '';
  let toastTimer = null;
  let lastChatSignature = '';
  let lastDocumentTitle = '';
  let startInFlight = false;
  let restartInFlight = false;

  // 画布状态
  const canvas = dom.board;
  // desynchronized 降低触控笔/鼠标到画布显示的延迟；不支持时浏览器会忽略。
  const ctx =
    canvas.getContext('2d', { alpha: true, desynchronized: true }) ||
    canvas.getContext('2d');
  let cssWidth = 0;
  let cssHeight = 0;
  let dpr = 1;
  let strokes = [];
  const strokeMap = new Map();
  let selectedColor = COLORS[0];
  let selectedWidth = SIZES[1].value;
  let canPaint = false;
  let activePointerId = null;
  let activeStroke = null;
  let pendingPoints = [];
  let flushTimer = null;
  let localStrokeSeq = 0;
  let resizeRaf = 0;

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  init();

  function init() {
    buildPalette();
    buildSizes();
    bindUiEvents();
    initFromUrlAndStorage();
    loadCategories();
    setupCanvas();
    setupSocket();
    showScreen('home');
    updateHomeStatus('connecting');
  }

  function loadSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        !parsed ||
        typeof parsed.code !== 'string' ||
        typeof parsed.playerId !== 'string' ||
        typeof parsed.token !== 'string'
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function saveSession(data) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(data));
    } catch {
      // 隐私模式下 localStorage 可能不可用；不影响本次游戏
    }
  }

  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {
      // 忽略
    }
    session = null;
  }

  function initFromUrlAndStorage() {
    const params = new URLSearchParams(location.search);
    const urlRoom = sanitizeRoomCode(params.get('room') || '');
    const savedName = safeStorageGet(NAME_KEY);

    if (savedName) dom.nameInput.value = savedName.slice(0, 12);

    // 从邀请链接进入时，自动切到“加入房间”并填好房间码
    if (urlRoom) {
      homeMode = 'join';
      dom.codeInput.value = urlRoom;
      // 如果本地还保存着另一个房间的会话，以邀请链接为准
      if (session && session.code !== urlRoom) {
        clearSession();
      }
    }

    updateHomeMode();
  }

  /**
   * 从服务端读取词库分类，填充首页和大厅的两个下拉框。
   * 服务端不可用时使用 FALLBACK_CATEGORIES，不影响游戏启动。
   */
  async function loadCategories() {
    let categories = FALLBACK_CATEGORIES;

    try {
      const response = await fetch('/api/categories', { cache: 'no-store' });
      if (response.ok) {
        const data = await response.json();
        const names = Array.isArray(data.categories)
          ? data.categories
              .map((item) => (typeof item === 'string' ? item : item.name))
              .filter(Boolean)
          : [];
        if (names.length > 0) categories = names;
      }
    } catch {
      // 离线 / 接口异常时继续使用内置分类
    }

    fillCategorySelect(dom.categorySelect, categories, '全部类型（随机混合）');
    fillCategorySelect(dom.settingCategory, categories, '全部类型');

    if (room && room.settings && room.settings.category) {
      dom.settingCategory.value = room.settings.category;
    }
  }

  function fillCategorySelect(select, categories, allLabel) {
    const current = select.value || 'all';
    const unique = [...new Set(categories)];
    select.replaceChildren();

    const allOption = document.createElement('option');
    allOption.value = 'all';
    allOption.textContent = allLabel;
    select.append(allOption);

    for (const name of unique) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      select.append(option);
    }

    select.value = unique.includes(current) || current === 'all' ? current : 'all';
  }

  // -------------------------------------------------------------------------
  // 页面切换与首页表单
  // -------------------------------------------------------------------------

  function showScreen(name) {
    if (currentScreen === name) {
      if (name === 'game') scheduleCanvasResize();
      return;
    }

    currentScreen = name;
    dom.body.dataset.screen = name;
    for (const screen of dom.screens) {
      screen.classList.toggle('active', screen.id === `screen-${name}`);
    }

    if (name === 'game') {
      scheduleCanvasResize();
    }
    if (name === 'home') {
      updateHomeStatus(socket && socket.connected ? 'online' : 'offline');
      setDocumentTitle('你画我猜 · 远程联机版');
    }
  }

  function updateHomeMode() {
    const isJoin = homeMode === 'join';
    dom.tabCreate.classList.toggle('active', !isJoin);
    dom.tabJoin.classList.toggle('active', isJoin);
    dom.tabCreate.setAttribute('aria-selected', String(!isJoin));
    dom.tabJoin.setAttribute('aria-selected', String(isJoin));
    dom.joinCodeField.hidden = !isJoin;
    dom.categoryField.hidden = isJoin;
    dom.primaryBtnText.textContent = isJoin ? '加入房间' : '创建房间';
    dom.codeInput.required = isJoin;
    setFormHint(
      isJoin
        ? '输入朋友发来的 5 位房间码。'
        : '创建后会生成一个 5 位房间码。',
    );
  }

  function bindUiEvents() {
    dom.tabCreate.addEventListener('click', () => {
      homeMode = 'create';
      updateHomeMode();
      dom.nameInput.focus();
    });
    dom.tabJoin.addEventListener('click', () => {
      homeMode = 'join';
      updateHomeMode();
      if (dom.codeInput.value) {
        dom.nameInput.focus();
      } else {
        dom.codeInput.focus();
      }
    });

    dom.homeForm.addEventListener('submit', handleHomeSubmit);

    dom.codeInput.addEventListener('input', () => {
      dom.codeInput.value = sanitizeRoomCode(dom.codeInput.value);
    });

    dom.copyCodeBtn.addEventListener('click', async () => {
      if (!room) return;
      const ok = await copyText(room.code);
      showToast(ok ? '房间码已复制' : '复制失败，请手动选择房间码', ok ? 'success' : 'error');
    });

    dom.copyLinkBtn.addEventListener('click', async () => {
      if (!room) return;
      const link = buildInviteLink(room.code);
      const ok = await copyText(`来玩你画我猜！房间码 ${room.code}\n${link}`);
      showToast(ok ? '邀请链接已复制，发给朋友吧' : '复制失败，请手动复制地址栏', ok ? 'success' : 'error');
    });

    dom.lobbyLeaveBtn.addEventListener('click', () => leaveCurrentRoom());
    dom.gameLeaveBtn.addEventListener('click', () => {
      if (room && room.status === 'playing') {
        const confirmed = window.confirm('确定退出本局吗？本局分数不会保留。');
        if (!confirmed) return;
      }
      leaveCurrentRoom();
    });
    dom.endLeaveBtn.addEventListener('click', () => leaveCurrentRoom());

    dom.settingDuration.addEventListener('change', updateSettings);
    dom.settingRounds.addEventListener('change', updateSettings);
    dom.settingCategory.addEventListener('change', updateSettings);

    dom.startBtn.addEventListener('click', startGame);
    dom.restartBtn.addEventListener('click', restartGame);
    dom.guessForm.addEventListener('submit', submitGuess);

    dom.undoBtn.addEventListener('click', () => {
      if (!socket || !canPaint) return;
      socket.emit('draw:undo');
    });

    dom.clearBtn.addEventListener('click', () => {
      if (!socket || !canPaint) return;
      if (!window.confirm('确定清空整张画布吗？')) return;
      stopLocalStroke(false);
      socket.emit('draw:clear');
    });

    window.addEventListener('resize', scheduleCanvasResize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleCanvasResize);
    }
  }

  function setFormHint(text, type = '') {
    dom.formHint.textContent = text;
    dom.formHint.className = `form-hint${type ? ` is-${type}` : ''}`;
  }

  async function handleHomeSubmit(event) {
    event.preventDefault();

    if (!socket || !socket.connected) {
      setFormHint('正在连接服务器，请稍等一下再试。', 'error');
      return;
    }

    const name = Array.from(dom.nameInput.value.trim()).slice(0, 12).join('');
    if (!name) {
      setFormHint('先给自己起个昵称吧。', 'error');
      dom.nameInput.focus();
      return;
    }

    const payload = { name };
    if (homeMode === 'join') {
      const code = sanitizeRoomCode(dom.codeInput.value);
      if (code.length < 4) {
        setFormHint('房间码不对，检查一下再输入。', 'error');
        dom.codeInput.focus();
        return;
      }
      payload.code = code;
    } else {
      payload.category = dom.categorySelect.value || 'all';
    }

    safeStorageSet(NAME_KEY, name);
    setPrimaryLoading(true);
    setFormHint(homeMode === 'join' ? '正在进入房间…' : '正在创建房间…');

    const eventName = homeMode === 'join' ? 'room:join' : 'room:create';
    socket.emit(eventName, payload, (response) => {
      setPrimaryLoading(false);

      if (!response || !response.ok) {
        const message = (response && response.message) || '操作失败，请重试';
        setFormHint(message, 'error');
        showToast(message, 'error');
        return;
      }

      session = {
        code: response.code,
        playerId: response.playerId,
        token: response.token,
        name,
      };
      saveSession(session);
      setFormHint('进入房间成功，正在同步…', 'success');
    });
  }

  function setPrimaryLoading(loading) {
    dom.primaryBtn.disabled = loading;
    if (loading) {
      dom.primaryBtnText.textContent =
        homeMode === 'join' ? '正在加入…' : '正在创建…';
    } else {
      dom.primaryBtnText.textContent =
        homeMode === 'join' ? '加入房间' : '创建房间';
    }
  }

  function updateSettings() {
    if (!socket || !room || !room.you.isHost || room.status !== 'lobby') return;

    const duration = Number(dom.settingDuration.value);
    const roundsPerPlayer = Number(dom.settingRounds.value);
    const category = dom.settingCategory.value || 'all';
    socket.emit(
      'room:settings',
      { duration, roundsPerPlayer, category },
      (response) => {
        if (response && !response.ok) {
          showToast(response.message || '设置失败', 'error');
        }
      },
    );
  }

  function startGame() {
    if (!socket || !room || startInFlight) return;
    startInFlight = true;
    dom.startBtn.disabled = true;
    dom.startBtn.textContent = '正在开局…';

    socket.emit('room:start', {}, (response) => {
      startInFlight = false;
      if (!response || !response.ok) {
        showToast((response && response.message) || '开局失败', 'error');
        if (room) {
          dom.startBtn.disabled = !room.canStart;
          dom.startBtn.textContent = '开始游戏';
        }
      }
    });
  }

  function restartGame() {
    if (!socket || !room || restartInFlight) return;
    restartInFlight = true;
    dom.restartBtn.disabled = true;

    socket.emit('room:restart', {}, (response) => {
      restartInFlight = false;
      dom.restartBtn.disabled = false;
      if (!response || !response.ok) {
        showToast((response && response.message) || '操作失败', 'error');
      }
    });
  }

  // -------------------------------------------------------------------------
  // Socket.IO
  // -------------------------------------------------------------------------

  function setupSocket() {
    socket = io({
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
      timeout: 15000,
      // 隧道/代理环境优先用 WebSocket，失败后再回退到轮询。
      transports: ['websocket', 'polling'],
    });

    socket.on('connect', () => {
      updateHomeStatus('online');
      setConnectionBanner('');
      // 上一次 resume 可能在断线时悬空了；新连接必须能重新发起。
      clearResumeTimer();
      resuming = false;
      if (session && !room) attemptResume();
    });

    socket.on('disconnect', () => {
      updateHomeStatus('offline');
      // 不要保持“正在恢复”的假状态，否则下一次 connect 会被 resuming 挡住。
      clearResumeTimer();
      resuming = false;
      setConnectionBanner('连接已断开，点这里重试');
      stopLocalStroke(false);
      updateInteractiveState();
      renderOverlay();
    });

    socket.on('connect_error', () => {
      updateHomeStatus('offline');
      setConnectionBanner('连不上服务器，点这里重试');
    });

    socket.on('room:state', handleRoomState);
    socket.on('round:timer', handleRoundTimer);
    socket.on('room:closed', handleRoomClosed);
    socket.on('session:replaced', handleSessionReplaced);

    socket.on('draw:history', (payload) => {
      if (!room || room.status === 'ended') return;
      setHistory(payload && payload.strokes);
    });

    socket.on('draw:begin', (payload) => {
      if (!payload || !payload.stroke) return;
      addRemoteStroke(payload.stroke);
    });

    socket.on('draw:points', (payload) => {
      if (!payload || typeof payload.strokeId !== 'string') return;
      appendRemotePoints(payload.strokeId, payload.points);
    });

    socket.on('draw:end', () => {
      // 笔画结束时前端无需额外处理，保留协议方便以后加“笔画回放”等效果
    });

    socket.on('draw:undo', (payload) => {
      if (!payload || typeof payload.strokeId !== 'string') return;
      removeStroke(payload.strokeId);
    });

    socket.on('draw:clear', () => {
      stopLocalStroke(false);
      setHistory([]);
    });

    // 手机从后台回来、页面从 bfcache 恢复、网络切换时，主动检查连接。
    window.addEventListener('online', ensureConnection);
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) ensureConnection();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) ensureConnection();
    });

    dom.connectionBanner.addEventListener('click', () => {
      if (!socket) return;
      if (!socket.connected) {
        setConnectionBanner('正在重新连接…');
        socket.connect();
        return;
      }
      if (session && !room) {
        attemptResume(true);
      }
    });

    socket.connect();
  }

  function clearResumeTimer() {
    if (resumeTimer) {
      window.clearTimeout(resumeTimer);
      resumeTimer = 0;
    }
  }

  function ensureConnection() {
    if (!socket) return;
    if (!socket.connected) {
      socket.connect();
      return;
    }
    if (session && !room) attemptResume();
  }

  function attemptResume(force = false) {
    if (!session || (socket && !socket.connected)) return;
    if (resuming && !force) return;

    clearResumeTimer();
    resuming = true;
    setConnectionBanner('正在恢复上次的房间…');

    resumeTimer = window.setTimeout(() => {
      resumeTimer = 0;
      resuming = false;
      setConnectionBanner('恢复房间超时，点这里重试');
    }, RESUME_TIMEOUT_MS);

    socket.emit(
      'room:resume',
      {
        code: session.code,
        playerId: session.playerId,
        token: session.token,
      },
      (response) => {
        clearResumeTimer();
        resuming = false;

        if (!response || !response.ok) {
          clearSession();
          room = null;
          setHistory([]);
          setConnectionBanner('');
          showScreen('home');
          showToast(
            (response && response.message) || '上次的房间已失效，请重新开始',
            'error',
          );
          return;
        }

        session = {
          ...session,
          code: response.code,
          playerId: response.playerId,
          token: response.token,
        };
        saveSession(session);
        setConnectionBanner('');
      },
    );
  }

  function handleRoomState(state) {
    if (!state || typeof state !== 'object' || !state.code || !state.you) return;
    // 主动离开后，可能还会收到一两帧旧房间状态；只忽略旧房间码，不影响马上创建的新房间
    if (
      Date.now() < ignoreStatesUntil &&
      state.code === ignoredRoomCode
    ) {
      return;
    }

    const previous = room;
    room = state;
    setConnectionBanner('');

    if (session) {
      session = {
        ...session,
        code: state.code,
        playerId: state.you.id,
        name: state.you.name,
      };
      saveSession(session);
    }

    updateUrlRoom(state.code);

    if (state.status === 'lobby') {
      showScreen('lobby');
      renderLobby(state);
    } else if (state.status === 'playing') {
      showScreen('game');
      renderGame(state);
    } else if (state.status === 'ended') {
      showScreen('end');
      renderEnd(state);
      stopLocalStroke(false);
    }

    updateInteractiveState();
    notifyTurnChange(previous, state);
  }

  function handleRoundTimer(payload) {
    if (!room || !room.round || !payload) return;
    if (payload.phase !== room.round.phase) return;
    const remaining = Number(payload.remaining);
    if (!Number.isFinite(remaining)) return;

    room.round.remaining = Math.max(0, remaining);
    renderTimer();
    if (room.round.phase === 'choosing') {
      // 选词阶段不重建词卡，避免每秒刷新导致点击丢失
      if (!dom.boardOverlay.classList.contains('show')) {
        renderOverlay();
      } else {
        const isDrawer = Boolean(room.you && room.you.isDrawer);
        setOverlayCountdown(
          `${remaining} 秒内${isDrawer ? '选一个词' : '等待画手选词'}`,
        );
      }
    } else if (
      room.round.phase === 'ready' ||
      room.round.phase === 'reveal'
    ) {
      renderOverlay();
    }
  }

  function handleRoomClosed(payload) {
    ignoredRoomCode = room ? room.code : '';
    ignoreStatesUntil = Date.now() + 1200;
    clearSession();
    room = null;
    stopLocalStroke(false);
    setHistory([]);
    setConnectionBanner('');
    showScreen('home');
    showToast((payload && payload.message) || '房间已关闭', 'error');
  }

  function handleSessionReplaced() {
    // 不在旧标签页里删 localStorage，否则会把新标签页的会话一起删掉
    ignoredRoomCode = room ? room.code : '';
    ignoreStatesUntil = Date.now() + 1200;
    session = null;
    room = null;
    stopLocalStroke(false);
    setHistory([]);
    setConnectionBanner('');
    showScreen('home');
    showToast('这个房间已在另一个页面打开', 'error');
  }

  function updateHomeStatus(status) {
    dom.homeStatusDot.className = 'status-dot';
    if (status === 'online') {
      dom.homeStatusDot.classList.add('online');
      dom.homeStatusText.textContent = '服务器已连接';
    } else if (status === 'offline') {
      dom.homeStatusDot.classList.add('offline');
      dom.homeStatusText.textContent = '服务器未连接';
    } else {
      dom.homeStatusText.textContent = '正在连接';
    }
  }

  function setConnectionBanner(text) {
    if (!text) {
      dom.connectionBanner.classList.remove('show');
      dom.connectionBanner.textContent = '';
      return;
    }
    dom.connectionBanner.textContent = text;
    dom.connectionBanner.classList.add('show');
  }

  function notifyTurnChange(previous, current) {
    if (!previous || !current || current.status !== 'playing' || !current.round) {
      return;
    }
    const previousTurn = previous.turn ? previous.turn.index : null;
    const currentTurn = current.turn ? current.turn.index : null;
    const isNewTurn =
      previous.status !== 'playing' || previousTurn !== currentTurn;

    if (!isNewTurn || current.round.phase === 'reveal') return;

    if (current.round.phase === 'choosing') {
      if (current.you.isDrawer) {
        showToast('轮到你选词啦！', 'success');
      } else if (current.turn && current.turn.drawerName) {
        showToast(`${current.turn.drawerName} 正在选词…`);
      }
      return;
    }

    if (current.you.isDrawer) {
      showToast('轮到你画啦！', 'success');
    } else if (current.turn && current.turn.drawerName) {
      showToast(`${current.turn.drawerName} 正在画，快猜！`);
    }
  }

  // -------------------------------------------------------------------------
  // 大厅渲染
  // -------------------------------------------------------------------------

  function renderLobby(state) {
    dom.lobbyCode.textContent = state.code;
    const connectedCount = state.players.filter((player) => player.connected).length;
    dom.lobbyOnline.textContent = `${connectedCount} 人在线`;
    dom.lobbyPlayerCount.textContent = String(state.players.length);
    dom.lobbyWaiting.textContent =
      state.players.length >= 8
        ? '房间已满'
        : connectedCount >= 2
          ? '人齐了，准备开局'
          : '等待加入…';

    dom.lobbyPlayers.replaceChildren();
    for (const player of state.players) {
      const li = document.createElement('li');
      li.className = 'player-row';
      if (player.id === state.you.id) li.classList.add('is-me');
      if (!player.connected) li.classList.add('is-offline');

      li.append(makeAvatar(player.name));

      const main = document.createElement('div');
      main.className = 'player-main';

      const name = document.createElement('span');
      name.className = 'player-name';
      name.textContent = player.name;
      main.append(name);

      const tags = document.createElement('div');
      tags.className = 'player-tags';
      if (player.isHost) tags.append(makeTag('房主', 'tag-host'));
      if (player.id === state.you.id) tags.append(makeTag('我', 'tag-me'));
      if (!player.connected) tags.append(makeTag('离线', 'tag-offline'));
      if (tags.childElementCount > 0) main.append(tags);

      li.append(main);

      if (player.connected) {
        const dot = document.createElement('span');
        dot.className = 'player-ready-dot';
        dot.title = '在线';
        li.append(dot);
      }

      dom.lobbyPlayers.append(li);
    }

    if (state.players.length < 2) {
      const empty = document.createElement('li');
      empty.className = 'empty-seat';
      empty.textContent = '邀请一位朋友进来…';
      dom.lobbyPlayers.append(empty);
    }

    const isHost = Boolean(state.you.isHost);
    dom.settingDuration.value = String(state.settings.duration);
    dom.settingRounds.value = String(state.settings.roundsPerPlayer);
    dom.settingCategory.value = state.settings.category || 'all';
    dom.settingDuration.disabled = !isHost;
    dom.settingRounds.disabled = !isHost;
    dom.settingCategory.disabled = !isHost;

    const categoryLabel =
      !state.settings.category || state.settings.category === 'all'
        ? '全部类型'
        : state.settings.category;

    dom.startBtn.hidden = !isHost;
    dom.hostOnlyHint.hidden = isHost;

    if (isHost) {
      dom.startBtn.disabled = !state.canStart || startInFlight;
      dom.startBtn.textContent = startInFlight ? '正在开局…' : '开始游戏';
      if (connectedCount < 2) {
        dom.startHint.textContent = '再等一位在线玩家就可以开始。';
      } else {
        dom.startHint.textContent = `共 ${connectedCount} 人，每人画 ${state.settings.roundsPerPlayer} 次 · ${categoryLabel}`;
      }
    } else {
      dom.startHint.textContent = '等待房主开始游戏。';
    }

    setDocumentTitle(`房间 ${state.code} · 你画我猜`);
  }

  function makeTag(text, className) {
    const tag = document.createElement('span');
    tag.className = `tag ${className}`;
    tag.textContent = text;
    return tag;
  }

  // -------------------------------------------------------------------------
  // 游戏渲染
  // -------------------------------------------------------------------------

  function renderGame(state) {
    if (!state.round || !state.turn) return;

    const isDrawer = Boolean(state.you.isDrawer);
    const round = state.round;
    const isReveal = round.phase === 'reveal';
    const isChoosing = round.phase === 'choosing';

    dom.gameCode.textContent = state.code;
    dom.turnNow.textContent = String(state.turn.index);
    dom.turnTotal.textContent = String(state.turn.total);

    dom.drawerPrompt.hidden = !isDrawer;
    dom.guesserPrompt.hidden = isDrawer;

    if (isDrawer) {
      const visibleWord = isChoosing
        ? '选题中…'
        : isReveal && round.reveal
          ? round.reveal.word
          : round.word || '—';
      dom.drawerWord.textContent = visibleWord;
      dom.drawerCategory.textContent = isChoosing
        ? '从下方 3 个词里选一个'
        : round.category
          ? `分类：${round.category}`
          : '';
    } else {
      if (isChoosing) {
        dom.guesserHint.textContent = '画手正在选词…';
      } else if (isReveal && round.reveal) {
        dom.guesserHint.textContent = `答案：${round.reveal.word}`;
      } else {
        dom.guesserHint.textContent = `提示：${round.category} · ${round.wordLength} 个字`;
      }
    }

    dom.guessedCount.textContent = String(round.guessedCount);
    dom.guesserTotal.textContent = String(round.guesserCount);

    renderTimer();
    renderOverlay();
    renderScores(state);
    renderChat(state.messages);

    const online = state.players.filter((player) => player.connected).length;
    dom.onlineCount.textContent = `${online} 人在线`;

    updateInteractiveState();
    updateBoardEmpty();
    scheduleCanvasResize();

    setDocumentTitle(`第 ${state.turn.index}/${state.turn.total} 回合 · 你画我猜`);
  }

  function renderTimer() {
    const round = room && room.round;
    if (!round) {
      dom.timerValue.textContent = '--';
      dom.timerUnit.textContent = '';
      dom.timerBadge.className = 'timer-badge';
      return;
    }

    const remaining = Math.max(0, Number(round.remaining) || 0);
    dom.timerValue.textContent = String(remaining);
    dom.timerBadge.className = 'timer-badge';

    if (round.phase === 'choosing') {
      dom.timerUnit.textContent = '秒选词';
      dom.timerBadge.classList.add('is-choosing');
    } else if (round.phase === 'ready') {
      dom.timerUnit.textContent = '秒后开始';
      dom.timerBadge.classList.add('is-ready');
    } else if (round.phase === 'reveal') {
      dom.timerUnit.textContent = '秒后继续';
      dom.timerBadge.classList.add('is-reveal');
    } else {
      dom.timerUnit.textContent = '秒';
      if (remaining <= 10) dom.timerBadge.classList.add('is-urgent');
    }
  }

  function renderOverlay() {
    const round = room && room.round;
    const overlayCard = dom.boardOverlay.querySelector('.overlay-card');

    if (
      !round ||
      !['choosing', 'ready', 'reveal'].includes(round.phase)
    ) {
      dom.boardOverlay.classList.remove('show', 'is-interactive');
      if (overlayCard) overlayCard.classList.remove('is-choosing');
      return;
    }

    const isDrawer = Boolean(room.you && room.you.isDrawer);
    const isChoosing = round.phase === 'choosing';
    const canChoose = isChoosing && isDrawer && socket && socket.connected;

    dom.boardOverlay.classList.add('show');
    dom.boardOverlay.classList.toggle('is-interactive', canChoose);
    if (overlayCard) overlayCard.classList.toggle('is-choosing', isChoosing);
    dom.overlayList.replaceChildren();

    if (isChoosing) {
      dom.overlayKicker.textContent = `第 ${room.turn.index} / ${room.turn.total} 回合 · 选题`;
      dom.overlayTitle.textContent = isDrawer ? '选一个词来画' : '画手正在选词';
      dom.overlayText.textContent = isDrawer
        ? '从下面 3 个词里挑一个，选完还有 3 秒准备时间。'
        : `${room.turn.drawerName} 正在从 3 个词里挑一个…`;

      const grid = document.createElement('div');
      grid.className = 'word-choice-grid';
      const choices = Array.isArray(round.wordChoices)
        ? round.wordChoices
        : [];

      if (isDrawer && choices.length > 0) {
        choices.forEach((choice, index) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'word-choice';
          button.disabled = !canChoose;
          button.setAttribute(
            'aria-label',
            `选择词语：${choice.word}，分类：${choice.category}`,
          );

          const category = document.createElement('span');
          category.className = 'choice-category';
          category.textContent = choice.category;

          const word = document.createElement('span');
          word.className = 'choice-word';
          word.textContent = choice.word;

          button.append(category, word);
          button.addEventListener('click', () => chooseWordChoice(index));
          grid.append(button);
        });
      } else {
        for (let i = 0; i < 3; i += 1) {
          const placeholder = document.createElement('div');
          placeholder.className = 'word-choice is-placeholder';
          const category = document.createElement('span');
          category.className = 'choice-category';
          category.textContent = '候选词';
          const word = document.createElement('span');
          word.className = 'choice-word';
          word.textContent = '?';
          placeholder.append(category, word);
          grid.append(placeholder);
        }
      }

      const tip = document.createElement('p');
      tip.className = 'choice-tip';
      tip.textContent = isDrawer
        ? '点击词卡选择；15 秒不选会自动随机选一个。'
        : '选好词后会显示分类和字数提示。';

      dom.overlayList.append(grid, tip);
      setOverlayCountdown(
        `${Math.max(0, round.remaining)} 秒内${isDrawer ? '选一个词' : '等待画手选词'}`,
      );
      return;
    }

    if (round.phase === 'ready') {
      dom.overlayKicker.textContent = `第 ${room.turn.index} / ${room.turn.total} 回合`;
      dom.overlayTitle.textContent = '准备开始';
      dom.overlayText.textContent = `${room.turn.drawerName} 已选好词，正在准备画笔…`;
      setOverlayCountdown(`${Math.max(0, round.remaining)} 秒后开始`);
      return;
    }

    const reveal = round.reveal || {};
    const reasonLabels = {
      'all-correct': '全员猜中',
      timeout: '时间到',
      'drawer-left': '画手离开',
      'no-guessers': '本回合结束',
    };

    dom.overlayKicker.textContent = reasonLabels[reveal.reason] || '答案揭晓';
    dom.overlayTitle.textContent = `「${reveal.word || round.word || ''}」`;
    dom.overlayText.textContent = reveal.category
      ? `分类：${reveal.category}`
      : '';

    const guessed = Array.isArray(reveal.guessed) ? reveal.guessed : [];
    if (guessed.length === 0) {
      const none = document.createElement('span');
      none.className = 'muted-small';
      none.textContent = '本回合没有人猜中';
      dom.overlayList.append(none);
    } else {
      for (const item of guessed) {
        const chip = document.createElement('span');
        chip.className = 'reveal-chip';
        chip.textContent = `${item.name} +${item.points}`;
        dom.overlayList.append(chip);
      }
    }

    if (Number(reveal.drawerBonus) > 0) {
      const bonus = document.createElement('span');
      bonus.className = 'reveal-chip';
      bonus.textContent = `画手奖励 +${reveal.drawerBonus}`;
      dom.overlayList.append(bonus);
    }

    setOverlayCountdown(`${Math.max(0, round.remaining)} 秒后继续`);
  }

  function chooseWordChoice(index) {
    if (
      !socket ||
      !room ||
      !room.round ||
      room.round.phase !== 'choosing' ||
      !room.you.isDrawer
    ) {
      return;
    }

    const buttons = dom.overlayList.querySelectorAll('button.word-choice');
    for (const button of buttons) button.disabled = true;

    socket.emit('round:chooseWord', { index }, (response) => {
      if (!response || !response.ok) {
        showToast((response && response.message) || '选词失败', 'error');
        renderOverlay();
        return;
      }
      showToast(`已选「${response.word}」，准备开始`, 'success');
    });
  }

  function setOverlayCountdown(text) {
    dom.overlayCountdown.replaceChildren();
    const strong = document.createElement('strong');
    strong.textContent = text.match(/\d+/)?.[0] || '';
    if (strong.textContent) {
      dom.overlayCountdown.append(strong);
      dom.overlayCountdown.append(
        document.createTextNode(text.replace(strong.textContent, '')),
      );
    } else {
      dom.overlayCountdown.textContent = text;
    }
  }

  function renderScores(state) {
    const round = state.round;
    const sorted = state.players
      .slice()
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'));

    dom.scoreList.replaceChildren();
    sorted.forEach((player, index) => {
      const li = document.createElement('li');
      li.className = 'score-row';
      if (round && player.id === round.drawerId) li.classList.add('is-drawer');
      if (player.id === state.you.id) li.classList.add('is-me');

      const rank = document.createElement('span');
      rank.className = 'score-rank';
      rank.textContent = String(index + 1);
      li.append(rank);

      li.append(makeAvatar(player.name, true));

      const main = document.createElement('div');
      main.className = 'score-main';

      const name = document.createElement('div');
      name.className = 'score-name';
      const nameText = document.createElement('span');
      nameText.textContent = player.name;
      name.append(nameText);

      if (round && player.id === round.drawerId) {
        name.append(makeTag('画', 'drawer-badge'));
      }
      main.append(name);

      const sub = document.createElement('div');
      sub.className = 'score-sub';
      if (!player.connected) {
        sub.textContent = '离线，等待重连';
      } else if (player.guessed) {
        sub.textContent = '已猜中';
      } else if (round && player.id === round.drawerId) {
        sub.textContent =
          round.phase === 'choosing' ? '正在选词' : '正在作画';
      } else {
        sub.textContent = '在线';
      }
      main.append(sub);

      li.append(main);

      if (player.guessed) {
        const check = document.createElement('span');
        check.className = 'guessed-mark';
        check.textContent = '✓';
        check.title = '已猜中';
        li.append(check);
      }

      const value = document.createElement('span');
      value.className = 'score-value';
      value.textContent = String(player.score);
      const unit = document.createElement('small');
      unit.textContent = ' 分';
      value.append(unit);
      li.append(value);

      dom.scoreList.append(li);
    });
  }

  function renderChat(messages) {
    if (!Array.isArray(messages)) messages = [];

    const signature = messages.length
      ? `${room ? room.code : ''}:${messages[messages.length - 1].id}`
      : `${room ? room.code : ''}:empty`;
    if (signature === lastChatSignature) return;

    const chat = dom.chatLog;
    const isNearBottom =
      chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;

    chat.replaceChildren();
    for (const message of messages) {
      const item = document.createElement('div');
      item.className = `chat-item chat-${message.kind || 'system'}`;
      item.textContent = message.text || '';
      chat.append(item);
    }

    lastChatSignature = signature;
    if (isNearBottom || messages.length <= 1) {
      chat.scrollTop = chat.scrollHeight;
    }
  }

  function updateInteractiveState() {
    if (!room) return;

    const round = room.round;
    const isDrawer = Boolean(room.you && room.you.isDrawer);
    const drawing = Boolean(round && round.phase === 'drawing');
    const isPlaying = room.status === 'playing';
    const connected = Boolean(socket && socket.connected);
    const alreadyGuessed = Boolean(
      round && room.you && round.guessedIds.includes(room.you.id),
    );

    canPaint = Boolean(isPlaying && isDrawer && drawing && connected);
    if (!canPaint) stopLocalStroke(false);

    dom.boardShell.classList.toggle('is-drawing', canPaint);
    dom.drawerTools.hidden = !isDrawer;
    if (isDrawer) {
      dom.drawerTools.classList.toggle('is-disabled', !canPaint);
      dom.undoBtn.disabled = !canPaint;
      dom.clearBtn.disabled = !canPaint;
    }

    let canGuess = Boolean(
      isPlaying && !isDrawer && drawing && connected && !alreadyGuessed,
    );
    if (isDrawer) {
      dom.guessInput.placeholder = '你是画手，看看大家怎么猜';
    } else if (!connected) {
      dom.guessInput.placeholder = '连接中断，正在重连…';
    } else if (room.status !== 'playing') {
      dom.guessInput.placeholder = '本局已结束';
    } else if (!round) {
      dom.guessInput.placeholder = '等待下一回合…';
    } else if (round.phase === 'choosing') {
      dom.guessInput.placeholder = '等画手从 3 个词里选一个…';
    } else if (round.phase === 'ready') {
      dom.guessInput.placeholder = '等画手准备好…';
    } else if (round.phase === 'reveal') {
      dom.guessInput.placeholder = '本回合结束，答案已公布';
    } else if (alreadyGuessed) {
      dom.guessInput.placeholder = '你已猜中，等待其他玩家';
    } else {
      dom.guessInput.placeholder = '输入你猜的词…';
    }

    if (alreadyGuessed && !dom.guessInput.disabled) {
      dom.guessInput.value = '';
    }

    dom.guessInput.disabled = !canGuess;
    dom.guessBtn.disabled = !canGuess;
    dom.guessForm.classList.toggle('is-locked', !canGuess);
  }

  function setDocumentTitle(title) {
    if (title === lastDocumentTitle) return;
    lastDocumentTitle = title;
    document.title = title;
  }

  // -------------------------------------------------------------------------
  // 结算页面
  // -------------------------------------------------------------------------

  function renderEnd(state) {
    const sorted = state.players
      .slice()
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'));
    const winner = sorted[0];

    if (winner) {
      dom.endSubtitle.textContent = `${winner.name} 以 ${winner.score} 分拿下本局第一！`;
    } else {
      dom.endSubtitle.textContent = '本局结束。';
    }

    dom.podium.replaceChildren();
    const top = sorted.slice(0, 3);
    const maxScore = Math.max(1, ...sorted.map((player) => player.score));
    const medals = ['🥇', '🥈', '🥉'];

    top.forEach((player, index) => {
      const card = document.createElement('div');
      card.className = `podium-card place-${index + 1}`;

      const medal = document.createElement('div');
      medal.className = 'podium-medal';
      medal.textContent = medals[index];
      card.append(medal);
      card.append(makeAvatar(player.name));

      const name = document.createElement('div');
      name.className = 'podium-name';
      name.textContent = player.name;
      card.append(name);

      const score = document.createElement('div');
      score.className = 'podium-score';
      score.textContent = String(player.score);
      const unit = document.createElement('small');
      unit.textContent = ' 分';
      score.append(unit);
      card.append(score);

      const bar = document.createElement('div');
      bar.className = 'podium-bar';
      const fill = document.createElement('i');
      fill.style.width = `${Math.max(6, (player.score / maxScore) * 100)}%`;
      bar.append(fill);
      card.append(bar);

      dom.podium.append(card);
    });

    // 超过 3 人时，下方补一份完整排名
    dom.fullRanking.replaceChildren();
    if (sorted.length > 3) {
      dom.fullRanking.hidden = false;
      const title = document.createElement('p');
      title.className = 'full-ranking-title';
      title.textContent = '完整排名';
      dom.fullRanking.append(title);

      sorted.forEach((player, index) => {
        const row = document.createElement('div');
        row.className = 'ranking-row';
        if (player.id === state.you.id) row.classList.add('is-me');

        const rank = document.createElement('span');
        rank.className = 'ranking-rank';
        rank.textContent = `${index + 1}.`;

        const name = document.createElement('span');
        name.className = 'ranking-name';
        name.textContent = player.name;

        const score = document.createElement('span');
        score.className = 'ranking-score';
        score.textContent = `${player.score} 分`;

        row.append(rank, name, score);
        dom.fullRanking.append(row);
      });
    } else {
      dom.fullRanking.hidden = true;
    }

    const isHost = Boolean(state.you.isHost);
    dom.restartBtn.hidden = !isHost;
    dom.restartHint.textContent = isHost
      ? '点击「再来一局」会回到大厅，所有分数清零。'
      : '等待房主开启下一局。';

    setDocumentTitle('本局结束 · 你画我猜');
  }

  // -------------------------------------------------------------------------
  // 离开房间
  // -------------------------------------------------------------------------

  function leaveCurrentRoom() {
    ignoredRoomCode = room ? room.code : '';
    ignoreStatesUntil = Date.now() + 1200;
    clearSession();
    room = null;
    stopLocalStroke(false);
    setHistory([]);
    setConnectionBanner('');

    if (socket && socket.connected) {
      socket.emit('room:leave');
    }

    showScreen('home');
    clearUrlRoom();
    setFormHint(
      homeMode === 'join'
        ? '输入朋友发来的 5 位房间码。'
        : '创建后会生成一个 5 位房间码。',
    );

    // 回到首页后重新尝试连接（如果刚才处于断线状态）
    if (socket && !socket.connected) socket.connect();
  }

  // -------------------------------------------------------------------------
  // 工具函数
  // -------------------------------------------------------------------------

  function sanitizeRoomCode(raw) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8);
  }

  function safeStorageGet(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // 忽略隐私模式限制
    }
  }

  function buildInviteLink(code) {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('room', code);
    return url.toString();
  }

  function updateUrlRoom(code) {
    try {
      const url = new URL(location.href);
      if (url.searchParams.get('room') !== code) {
        url.searchParams.set('room', code);
        history.replaceState(null, '', url);
      }
    } catch {
      // 某些受限环境下 history API 可能不可用
    }
  }

  function clearUrlRoom() {
    try {
      const url = new URL(location.href);
      if (url.searchParams.has('room')) {
        url.searchParams.delete('room');
        history.replaceState(null, '', url);
      }
    } catch {
      // 忽略
    }
  }

  function makeAvatar(name, small = false) {
    const avatar = document.createElement('span');
    avatar.className = `avatar${small ? ' avatar-small' : ''}`;
    avatar.style.background = avatarColor(name);
    avatar.textContent = Array.from(name || '?')[0] || '?';
    avatar.setAttribute('aria-hidden', 'true');
    return avatar;
  }

  function avatarColor(name) {
    const palette = ['#ef6351', '#2a9d8f', '#277da1', '#7b61ff', '#b56576', '#d97706', '#5f7a3f'];
    let hash = 0;
    for (const char of Array.from(name || '?')) {
      hash = (hash * 31 + char.codePointAt(0)) % 100000;
    }
    return palette[hash % palette.length];
  }

  function showToast(message, type = 'info') {
    window.clearTimeout(toastTimer);
    dom.toast.textContent = message;
    dom.toast.className = 'toast show';
    if (type === 'error') dom.toast.classList.add('is-error');
    if (type === 'success') dom.toast.classList.add('is-success');

    toastTimer = window.setTimeout(() => {
      dom.toast.classList.remove('show');
    }, 2800);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // 继续走降级方案
    }

    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.append(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // 画笔工具栏
  // -------------------------------------------------------------------------

  function buildPalette() {
    dom.colorSwatches.replaceChildren();
    COLORS.forEach((color, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'color-swatch';
      button.style.setProperty('--swatch', color);
      button.title = `颜色 ${index + 1}`;
      button.setAttribute('aria-label', `选择颜色 ${index + 1}`);
      button.setAttribute('aria-pressed', String(color === selectedColor));
      if (color === selectedColor) button.classList.add('active');

      button.addEventListener('click', () => {
        selectedColor = color;
        updateSwatchSelection();
      });
      dom.colorSwatches.append(button);
    });
  }

  function updateSwatchSelection() {
    [...dom.colorSwatches.children].forEach((button, index) => {
      const active = COLORS[index] === selectedColor;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function buildSizes() {
    dom.sizeButtons.replaceChildren();
    SIZES.forEach((size) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'size-btn';
      button.style.setProperty('--dot', `${Math.max(6, size.value)}px`);
      button.title = `${size.label}画笔`;
      button.setAttribute('aria-label', `${size.label}画笔`);
      button.setAttribute('aria-pressed', String(size.value === selectedWidth));
      if (size.value === selectedWidth) button.classList.add('active');

      const dot = document.createElement('span');
      button.append(dot);

      button.addEventListener('click', () => {
        selectedWidth = size.value;
        updateSizeSelection();
      });
      dom.sizeButtons.append(button);
    });
  }

  function updateSizeSelection() {
    [...dom.sizeButtons.children].forEach((button, index) => {
      const active = SIZES[index].value === selectedWidth;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  // -------------------------------------------------------------------------
  // Canvas 基础绘制
  // -------------------------------------------------------------------------

  function setupCanvas() {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('lostpointercapture', onLostPointerCapture);
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());

    if ('ResizeObserver' in window) {
      const observer = new ResizeObserver(scheduleCanvasResize);
      observer.observe(dom.boardShell);
    }

    scheduleCanvasResize();
  }

  function scheduleCanvasResize() {
    if (resizeRaf) return;
    resizeRaf = window.requestAnimationFrame(() => {
      resizeRaf = 0;
      resizeCanvas();
    });
  }

  function resizeCanvas() {
    if (currentScreen !== 'game') return;

    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;

    const nextWidth = Math.round(rect.width * 100) / 100;
    const nextHeight = Math.round(rect.height * 100) / 100;
    // 2.5× DPR 在高分屏上会产生过大的画布缓冲区，拖动时很容易掉帧。
    // 1.5× 对笔迹清晰度足够，Canvas 2D 的填充压力会小很多。
    const nextDpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const nextCanvasWidth = Math.max(1, Math.round(nextWidth * nextDpr));
    const nextCanvasHeight = Math.max(1, Math.round(nextHeight * nextDpr));

    if (
      Math.abs(nextWidth - cssWidth) < 0.5 &&
      Math.abs(nextHeight - cssHeight) < 0.5 &&
      canvas.width === nextCanvasWidth &&
      canvas.height === nextCanvasHeight &&
      Math.abs(nextDpr - dpr) < 0.01
    ) {
      return;
    }

    cssWidth = nextWidth;
    cssHeight = nextHeight;
    dpr = nextDpr;

    canvas.width = nextCanvasWidth;
    canvas.height = nextCanvasHeight;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    redrawAll();
  }

  function clearCanvas() {
    if (!cssWidth || !cssHeight) return;
    ctx.clearRect(0, 0, cssWidth, cssHeight);
  }

  function redrawAll() {
    clearCanvas();
    for (const stroke of strokes) {
      drawStroke(stroke, 0);
    }
  }

  /**
   * 从 fromIndex 开始绘制笔迹增量。
   * fromIndex 是“已经画过的点数”，新点从数组这个位置继续画。
   */
  function drawStroke(stroke, fromIndex = 0) {
    const points = stroke && stroke.points;
    if (!Array.isArray(points) || points.length === 0) return;
    if (!cssWidth || !cssHeight) return;

    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (points.length === 1 && fromIndex === 0) {
      ctx.beginPath();
      ctx.arc(
        points[0].x * cssWidth,
        points[0].y * cssHeight,
        Math.max(0.8, stroke.width / 2),
        0,
        Math.PI * 2,
      );
      ctx.fill();
      return;
    }

    const start = Math.max(1, fromIndex);
    const first = Math.max(0, start - 1);
    ctx.beginPath();
    ctx.moveTo(points[first].x * cssWidth, points[first].y * cssHeight);
    for (let i = start; i < points.length; i += 1) {
      ctx.lineTo(points[i].x * cssWidth, points[i].y * cssHeight);
    }
    ctx.stroke();
  }

  function setHistory(rawStrokes) {
    strokes = [];
    strokeMap.clear();

    if (Array.isArray(rawStrokes)) {
      for (const raw of rawStrokes) {
        const stroke = normalizeRemoteStroke(raw);
        if (!stroke) continue;
        strokes.push(stroke);
        strokeMap.set(stroke.id, stroke);
      }
    }

    redrawAll();
    updateBoardEmpty();
  }

  function normalizeRemoteStroke(raw) {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') {
      return null;
    }
    if (!Array.isArray(raw.points) || raw.points.length === 0) return null;

    const points = [];
    for (const point of raw.points.slice(0, 6000)) {
      if (
        point &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y) &&
        point.x >= 0 &&
        point.x <= 1 &&
        point.y >= 0 &&
        point.y <= 1
      ) {
        points.push({ x: point.x, y: point.y });
      }
    }
    if (points.length === 0) return null;

    return {
      id: raw.id,
      color: COLORS.includes(raw.color) ? raw.color : COLORS[0],
      width: [3, 6, 10, 18].includes(Number(raw.width)) ? Number(raw.width) : 6,
      points,
    };
  }

  function addRemoteStroke(raw) {
    const stroke = normalizeRemoteStroke(raw);
    if (!stroke || strokeMap.has(stroke.id)) return;

    strokes.push(stroke);
    strokeMap.set(stroke.id, stroke);
    drawStroke(stroke, 0);
    updateBoardEmpty();
  }

  function appendRemotePoints(strokeId, rawPoints) {
    const stroke = strokeMap.get(strokeId);
    if (!stroke || !Array.isArray(rawPoints)) return;

    const oldLength = stroke.points.length;
    for (const point of rawPoints.slice(0, 200)) {
      if (
        point &&
        Number.isFinite(point.x) &&
        Number.isFinite(point.y) &&
        point.x >= 0 &&
        point.x <= 1 &&
        point.y >= 0 &&
        point.y <= 1
      ) {
        stroke.points.push({ x: point.x, y: point.y });
      }
    }

    if (stroke.points.length > oldLength) {
      drawStroke(stroke, oldLength);
      updateBoardEmpty();
    }
  }

  function removeStroke(strokeId) {
    const index = strokes.findIndex((stroke) => stroke.id === strokeId);
    if (index === -1) return;
    strokes.splice(index, 1);
    strokeMap.delete(strokeId);
    redrawAll();
    updateBoardEmpty();
  }

  function updateBoardEmpty() {
    const round = room && room.round;
    const shouldShow =
      currentScreen === 'game' &&
      Boolean(round) &&
      (round.phase === 'ready' || round.phase === 'drawing') &&
      strokes.length === 0;

    dom.boardEmpty.hidden = !shouldShow;
    if (shouldShow) {
      const isDrawer = Boolean(room.you && room.you.isDrawer);
      const label = dom.boardEmpty.querySelector('p');
      if (label) {
        label.textContent = isDrawer ? '在这里画' : '等待画手落笔…';
      }
    }
  }

  // -------------------------------------------------------------------------
  // 本地绘画：Pointer Events 同时支持鼠标、手指和触控笔
  // -------------------------------------------------------------------------

  function onPointerDown(event) {
    if (!canPaint || !socket || !socket.connected) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (activePointerId !== null) return;

    const point = pointFromEvent(event);
    if (!point) return;

    event.preventDefault();
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // 某些浏览器可能不支持捕获，忽略即可
    }

    localStrokeSeq += 1;
    const stroke = {
      id: `s${Date.now().toString(36)}${localStrokeSeq.toString(36)}`,
      color: selectedColor,
      width: selectedWidth,
      points: [point],
    };

    activePointerId = event.pointerId;
    activeStroke = stroke;
    pendingPoints = [];
    strokes.push(stroke);
    strokeMap.set(stroke.id, stroke);

    socket.emit('draw:begin', {
      strokeId: stroke.id,
      color: stroke.color,
      width: stroke.width,
      point,
    });

    drawStroke(stroke, 0);
    updateBoardEmpty();
  }

  function onPointerMove(event) {
    if (event.pointerId !== activePointerId || !activeStroke) return;

    event.preventDefault();
    const point = pointFromEvent(event);
    if (!point) return;

    const last = activeStroke.points[activeStroke.points.length - 1];
    if (last) {
      const dx = (point.x - last.x) * cssWidth;
      const dy = (point.y - last.y) * cssHeight;
      if (dx * dx + dy * dy < 0.35) return;
    }

    const oldLength = activeStroke.points.length;
    activeStroke.points.push(point);
    drawStroke(activeStroke, oldLength);

    pendingPoints.push(point);
    schedulePointFlush();
  }

  function onPointerUp(event) {
    if (event.pointerId !== activePointerId) return;
    finishLocalStroke();
  }

  function onLostPointerCapture(event) {
    if (event.pointerId === activePointerId) finishLocalStroke();
  }

  function pointFromEvent(event) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function schedulePointFlush() {
    if (flushTimer) return;
    flushTimer = window.setTimeout(() => {
      flushTimer = null;
      flushPendingPoints();
    }, 32);
  }

  function flushPendingPoints() {
    if (!socket || !socket.connected || !activeStroke) {
      pendingPoints = [];
      return;
    }
    if (pendingPoints.length === 0) return;

    const points = pendingPoints.splice(0, pendingPoints.length);
    socket.emit('draw:points', { strokeId: activeStroke.id, points });
  }

  function finishLocalStroke() {
    if (!activeStroke) {
      activePointerId = null;
      return;
    }

    if (flushTimer) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushPendingPoints();

    const strokeId = activeStroke.id;
    if (socket && socket.connected) {
      socket.emit('draw:end', { strokeId });
    }

    const pointerId = activePointerId;
    activePointerId = null;
    activeStroke = null;
    pendingPoints = [];

    if (pointerId !== null) {
      try {
        if (canvas.hasPointerCapture(pointerId)) {
          canvas.releasePointerCapture(pointerId);
        }
      } catch {
        // 忽略
      }
    }
  }

  function stopLocalStroke(sendEnd = true) {
    if (!activeStroke) return;

    if (flushTimer) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
    flushPendingPoints();

    if (sendEnd && socket && socket.connected) {
      socket.emit('draw:end', { strokeId: activeStroke.id });
    }

    const pointerId = activePointerId;
    activePointerId = null;
    activeStroke = null;
    pendingPoints = [];

    if (pointerId !== null) {
      try {
        if (canvas.hasPointerCapture(pointerId)) {
          canvas.releasePointerCapture(pointerId);
        }
      } catch {
        // 忽略
      }
    }
  }

  // -------------------------------------------------------------------------
  // 猜词
  // -------------------------------------------------------------------------

  function submitGuess(event) {
    event.preventDefault();
    if (!socket || !room || !room.round) return;

    const text = dom.guessInput.value.trim();
    if (!text) return;
    if (dom.guessInput.disabled) return;

    dom.guessInput.value = '';

    socket.emit('guess', { text }, (response) => {
      if (!response || !response.ok) {
        showToast((response && response.message) || '猜词失败', 'error');
        return;
      }
      if (response.correct) {
        showToast(`猜中了！+${response.points} 分`, 'success');
      }
    });
  }
})();
