/* ─── SHARED UTILITIES ──────────────────────────────────────── */
function $(id) { return document.getElementById(id); }
function qs(sel, ctx) { return (ctx || document).querySelector(sel); }
function qsa(sel, ctx) { return [...(ctx || document).querySelectorAll(sel)]; }

function toast(msg, type = 'info') {
  const c = $('toastContainer'); if (!c) return;
  const icons = { success: '✅', error: '❌', info: 'ℹ️' };
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `<span>${icons[type] || 'ℹ️'}</span><span>${msg}</span>`;
  c.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function openModal(id) { $(id) && $(id).classList.add('open'); }
function closeModal(id) { $(id) && $(id).classList.remove('open'); }

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function formatDateTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const diffMs = now - d;
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 7) return `${diffD}d ago`;
  return d.toLocaleDateString();
}

function avatarInitials(name) {
  return (name || '?').slice(0, 2).toUpperCase();
}

function copyText(text) {
  navigator.clipboard.writeText(text).then(() => toast('Copied!', 'success')).catch(() => toast('Copy failed', 'error'));
}

// Toggle password visibility
document.addEventListener('click', (e) => {
  if (e.target.classList.contains('toggle-pw')) {
    const inp = $(e.target.dataset.target);
    if (!inp) return;
    inp.type = inp.type === 'password' ? 'text' : 'password';
    e.target.classList.toggle('fa-eye');
    e.target.classList.toggle('fa-eye-slash');
  }
  if (e.target.dataset.close) closeModal(e.target.dataset.close);
  if (e.target.dataset.copy) {
    const el = $(e.target.dataset.copy);
    if (el) copyText(el.textContent.trim());
  }
});

// Close modal on backdrop click
document.querySelectorAll('.modal-overlay').forEach(o => {
  o.addEventListener('click', (e) => { if (e.target === o) closeModal(o.id); });
});


/* ═══════════════════════════════════════════════════════════════
   LOBBY PAGE
═══════════════════════════════════════════════════════════════ */
if (document.body.classList.contains('lobby-page')) {

  const socket = io();

  let currentFilter = 'all';
  let searchQuery = '';
  let statsInterval;
  let pendingRoomCode = null;  // for password modal
  let pendingUserName = null;
  let createdRoom = null;

  // ─── INIT ───────────────────────────────────────────────────
  loadStats();
  loadRooms();
  statsInterval = setInterval(() => { loadStats(); }, 10000);

  // Restore last username
  const lastUser = localStorage.getItem('anonLastUser') || '';
  if ($('createUserName')) $('createUserName').value = lastUser;
  if ($('joinCodeUserName')) $('joinCodeUserName').value = lastUser;

  // Handle invite link
  const urlParams = new URLSearchParams(location.search);
  const inviteCode = urlParams.get('room');
  if (inviteCode) {
    localStorage.setItem('anonPendingRoom', inviteCode);
    history.replaceState({}, '', '/');
    handleJoinRoom(inviteCode, '');
  }

  // ─── STATS ──────────────────────────────────────────────────
  async function loadStats() {
    try {
      const r = await fetch('/api/stats');
      const d = await r.json();
      $('statTotalRooms').textContent = d.totalRooms;
      $('statOnline').textContent = d.totalOnline;
      $('statMessages').textContent = d.totalMessages;
      $('statPublic').textContent = d.publicCount;
      $('statProtected').textContent = d.protectedCount;
      $('statPrivate').textContent = d.privateCount;
    } catch {}
  }

  // ─── ROOMS ──────────────────────────────────────────────────
  async function loadRooms() {
    const grid = $('roomsGrid');
    if (!grid) return;
    grid.innerHTML = '<div class="rooms-loading"><div class="spinner"></div><p>Loading rooms…</p></div>';
    try {
      const params = new URLSearchParams({ filter: currentFilter, search: searchQuery });
      const r = await fetch('/api/rooms?' + params);
      const d = await r.json();
      renderRooms(d.rooms);
    } catch {
      grid.innerHTML = '<div class="rooms-empty"><i class="fa-solid fa-triangle-exclamation"></i><h3>Failed to load rooms</h3></div>';
    }
  }

  function renderRooms(rooms) {
    const grid = $('roomsGrid');
    if (!rooms.length) {
      grid.innerHTML = '<div class="rooms-empty"><i class="fa-solid fa-ghost"></i><h3>No rooms yet</h3><p>Be the first to create one!</p></div>';
      return;
    }
    grid.innerHTML = rooms.map(r => `
      <div class="room-card" data-code="${r.roomCode}" data-type="${r.roomType}" data-name="${r.roomName}">
        <div class="room-card-header">
          <div>
            <div class="room-card-title">${escapeHtml(r.roomName)}</div>
            <span class="room-card-code">${r.roomCode}</span>
          </div>
          <span class="badge ${r.roomType}">
            ${r.roomType === 'public' ? '🌐' : r.roomType === 'protected' ? '🔒' : '👁️'}
            ${r.roomType}
          </span>
        </div>
        <div class="room-card-meta">
          <span class="room-meta-item online">
            <span class="room-online-dot ${r.onlineUsers > 0 ? 'active' : ''}"></span>
            ${r.onlineUsers} online
          </span>
          <span class="room-meta-item"><i class="fa-solid fa-message"></i> ${r.totalMessages} msgs</span>
          <span class="room-meta-item"><i class="fa-solid fa-user"></i> ${escapeHtml(r.ownerName)}</span>
          <span class="room-meta-item"><i class="fa-solid fa-clock"></i> ${formatDateTime(r.lastActivity)}</span>
        </div>
      </div>
    `).join('');

    qsa('.room-card').forEach(card => {
      card.addEventListener('click', () => {
        const code = card.dataset.code;
        const type = card.dataset.type;
        handleJoinRoom(code, type === 'protected' ? 'need-password' : '');
      });
    });
  }

  function escapeHtml(str) {
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ─── JOIN FLOW ───────────────────────────────────────────────
  async function handleJoinRoom(code, hint) {
    const savedUser = localStorage.getItem('anonLastUser') || '';

    // Try to get room info first
    let roomInfo;
    try {
      const r = await fetch(`/api/rooms/${code}`);
      if (!r.ok) { toast('Room not found', 'error'); return; }
      roomInfo = await r.json();
    } catch { toast('Network error', 'error'); return; }

    if (roomInfo.hasPassword) {
      // Show password modal
      pendingRoomCode = code;
      $('passwordRoomName').textContent = roomInfo.roomName;
      $('pwUserName').value = savedUser;
      $('pwInput').value = '';
      $('pwError').textContent = '';
      openModal('modalPassword');
    } else {
      // Public: enter directly — ask for name if needed
      const name = savedUser || prompt('Enter your name:');
      if (!name || !name.trim()) return;
      enterRoom(code, name.trim());
    }
  }

  async function enterRoom(code, userName) {
    localStorage.setItem('anonLastUser', userName);
    localStorage.setItem('anonLastRoom', code);
    location.href = `/chat.html?room=${code}&name=${encodeURIComponent(userName)}`;
  }

  // ─── PASSWORD MODAL ──────────────────────────────────────────
  $('btnSubmitPassword').addEventListener('click', async () => {
    const name = $('pwUserName').value.trim();
    const pw = $('pwInput').value;
    $('pwError').textContent = '';
    if (!name) { $('pwError').textContent = 'Please enter your name'; return; }
    if (!pw) { $('pwError').textContent = 'Please enter the password'; return; }

    const btn = $('btnSubmitPassword');
    btn.disabled = true; btn.textContent = 'Checking…';

    try {
      const r = await fetch('/api/rooms/join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomCode: pendingRoomCode, password: pw })
      });
      const d = await r.json();
      if (!r.ok) { $('pwError').textContent = d.error || 'Wrong password'; return; }
      closeModal('modalPassword');
      enterRoom(pendingRoomCode, name);
    } catch { $('pwError').textContent = 'Network error'; }
    finally { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-unlock"></i> Enter Room'; }
  });

  $('pwInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnSubmitPassword').click(); });

  // ─── CREATE ROOM ─────────────────────────────────────────────
  $('btnCreateRoom').addEventListener('click', () => {
    $('createUserName').value = localStorage.getItem('anonLastUser') || '';
    openModal('modalCreate');
  });
  $('heroCreate').addEventListener('click', () => {
    $('createUserName').value = localStorage.getItem('anonLastUser') || '';
    openModal('modalCreate');
  });

  // Room type selection
  qsa('[name="roomType"]').forEach(radio => {
    radio.addEventListener('change', () => {
      const val = radio.value;
      $('groupPassword').style.display = (val === 'protected') ? 'flex' : 'none';
      $('groupPrivateOptional').style.display = (val === 'private') ? 'flex' : 'none';
      if (val === 'protected') $('passwordLabel').textContent = 'Room Password';
      if (val !== 'protected') $('createPassword').value = '';
    });
  });

  $('privateUsePassword').addEventListener('change', function() {
    if (this.checked) {
      $('groupPassword').style.display = 'flex';
      $('passwordLabel').textContent = 'Room Password (Optional)';
    } else {
      $('groupPassword').style.display = 'none';
      $('createPassword').value = '';
    }
  });

  $('btnSubmitCreate').addEventListener('click', async () => {
    const userName = $('createUserName').value.trim();
    const roomName = $('createRoomName').value.trim();
    const roomType = qs('[name="roomType"]:checked')?.value || 'public';
    const password = $('createPassword').value;

    if (!userName) { toast('Enter your name', 'error'); return; }
    if (!roomName) { toast('Enter a room name', 'error'); return; }
    if (roomType === 'protected' && !password) { toast('Protected rooms require a password', 'error'); return; }

    const btn = $('btnSubmitCreate');
    btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creating…';

    try {
      const r = await fetch('/api/rooms/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userName, roomName, roomType, password: password || undefined })
      });
      const d = await r.json();
      if (!r.ok) { toast(d.error || 'Failed', 'error'); return; }

      localStorage.setItem('anonLastUser', userName);
      createdRoom = { ...d, userName };
      closeModal('modalCreate');
      showRoomCreated(d.roomCode, d.roomName, d.roomType, userName);
    } catch { toast('Network error', 'error'); }
    finally { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-rocket"></i> Create Room'; }
  });

  function showRoomCreated(code, name, type, userName) {
    $('createdRoomName').textContent = name;
    $('createdRoomType').textContent = type;
    $('createdRoomType').className = `badge ${type}`;
    $('createdRoomCode').textContent = code;
    const link = `${location.origin}/?room=${code}`;
    $('createdInviteLink').textContent = link;
    createdRoom = { roomCode: code, roomName: name, roomType: type, userName };
    openModal('modalRoomCreated');
  }

  $('btnEnterCreated').addEventListener('click', () => {
    if (createdRoom) enterRoom(createdRoom.roomCode, createdRoom.userName);
  });

  // ─── JOIN WITH CODE ──────────────────────────────────────────
  $('heroJoinCode').addEventListener('click', () => openModal('modalJoinCode'));

  $('btnJoinCode').addEventListener('click', async () => {
    const name = $('joinCodeUserName').value.trim();
    const code = $('joinCodeInput').value.trim().toUpperCase();
    if (!name) { toast('Enter your name', 'error'); return; }
    if (!code) { toast('Enter room code', 'error'); return; }
    closeModal('modalJoinCode');
    await handleJoinRoom(code, '');
  });
  $('joinCodeInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('btnJoinCode').click(); });

  // ─── SEARCH & FILTER ─────────────────────────────────────────
  let searchTimer;
  $('searchInput').addEventListener('input', () => {
    searchQuery = $('searchInput').value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadRooms, 300);
  });

  qsa('.filter-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      qsa('.filter-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentFilter = tab.dataset.filter;
      loadRooms();
    });
  });

  // ─── SOCKET: realtime lobby ──────────────────────────────────
  socket.on('lobby_update', () => { loadRooms(); loadStats(); });
  socket.on('lobby_stat_update', () => { loadStats(); });
}


/* ═══════════════════════════════════════════════════════════════
   CHAT PAGE
═══════════════════════════════════════════════════════════════ */
if (document.body.classList.contains('chat-page')) {

  const params = new URLSearchParams(location.search);
  const roomCode = params.get('room');
  let myName = params.get('name') || localStorage.getItem('anonLastUser') || 'Anonymous';

  if (!roomCode) { location.href = '/'; }

  const socket = io();
  let messages = [];
  let onlineUsers = [];
  let roomInfo = {};
  let replyingTo = null;
  let contextTarget = null;
  let soundEnabled = true;
  let typingTimer;
  let isTyping = false;
  let typingUsers = {};

  // ─── AUDIO ──────────────────────────────────────────────────
  // Generate a simple beep using Web Audio API
  function playNotif() {
    if (!soundEnabled) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = 880;
      osc.type = 'sine';
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.start(ctx.currentTime);
      osc.stop(ctx.currentTime + 0.25);
    } catch {}
  }

  $('btnSound').addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    $('btnSound').innerHTML = soundEnabled
      ? '<i class="fa-solid fa-volume-high"></i>'
      : '<i class="fa-solid fa-volume-xmark"></i>';
    toast(soundEnabled ? 'Sound on' : 'Sound off', 'info');
  });

  // ─── LOAD ROOM ───────────────────────────────────────────────
  async function initChat() {
    try {
      const r = await fetch(`/api/rooms/${roomCode}`);
      if (!r.ok) { toast('Room not found', 'error'); setTimeout(() => location.href = '/', 2000); return; }
      roomInfo = await r.json();

      // Update UI
      document.title = `${roomInfo.roomName} — AnonChat`;
      $('topbarRoomName').textContent = roomInfo.roomName;
      $('sidebarRoomName').textContent = roomInfo.roomName;
      $('sidebarRoomType').textContent = roomInfo.roomType;
      $('sidebarRoomType').className = `badge ${roomInfo.roomType}`;
      $('sidebarCode').textContent = roomCode;
      $('sidebarOwner').textContent = roomInfo.ownerName;
      $('sidebarCreated').textContent = 'Created ' + formatDateTime(roomInfo.createdAt);

      const inviteLink = `${location.origin}/?room=${roomCode}`;
      $('sidebarInviteCode').textContent = roomCode;
      $('sidebarInviteLink').textContent = inviteLink;

      $('copyCode').onclick = () => copyText(roomCode);
      $('copyLink').onclick = () => copyText(inviteLink);

      // Render existing messages
      $('chatLoading').remove();
      messages = roomInfo.messages || [];
      messages.forEach(renderMessage);
      scrollToBottom();

      // Join socket room
      socket.emit('join_room', { roomCode, userName: myName });
    } catch (err) {
      toast('Failed to load room', 'error');
    }
  }

  initChat();

  // ─── RENDER MESSAGE ──────────────────────────────────────────
  function renderMessage(msg) {
    const isOwn = msg.sender === myName;
    const wrap = document.createElement('div');
    wrap.className = `msg-group ${isOwn ? 'own' : 'other'}`;
    wrap.dataset.id = msg.id;

    let replyHtml = '';
    if (msg.replyTo) {
      const orig = messages.find(m => m.id === msg.replyTo);
      if (orig) {
        replyHtml = `<div class="reply-quote">
          <span class="reply-quote-sender">${escHtml(orig.sender)}</span>
          <span class="reply-quote-text">${escHtml(orig.text.slice(0, 80))}</span>
        </div>`;
      }
    }

    const avatarHtml = !isOwn ? `<div class="msg-avatar">${avatarInitials(msg.sender)}</div>` : '';
    const editedHtml = msg.edited ? `<span class="msg-edited">(edited)</span>` : '';

    wrap.innerHTML = `
      ${!isOwn ? `<div class="msg-sender">${escHtml(msg.sender)}</div>` : ''}
      <div class="msg-bubble-wrap">
        ${avatarHtml}
        <div class="msg-bubble">
          ${replyHtml}
          <div class="msg-text">${escHtml(msg.text)}</div>
          <div class="msg-meta">
            <span class="msg-time">${formatTime(msg.timestamp)}</span>
            ${editedHtml}
          </div>
        </div>
      </div>
    `;

    wrap.querySelector('.msg-bubble').addEventListener('click', (e) => {
      showContext(e, msg, isOwn);
    });

    $('chatMessages').appendChild(wrap);
  }

  function updateOnlineUI(count) {
    $('topbarOnline').textContent = `${count} online`;
    $('sidebarOnlineCount').textContent = count;
  }

  function renderUsersList() {
    const list = $('usersList');
    list.innerHTML = onlineUsers.map(u => `
      <div class="user-item">
        <div class="user-avatar">${avatarInitials(u)}</div>
        <span class="user-name">${escHtml(u)}</span>
        ${u === myName ? '<span class="user-you">you</span>' : ''}
      </div>
    `).join('');
  }

  function escHtml(str) {
    return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  function scrollToBottom(force) {
    const el = $('chatMessages');
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
    if (force || nearBottom) el.scrollTop = el.scrollHeight;
  }

  function addSysMsg(text) {
    const el = document.createElement('div');
    el.className = 'sys-msg';
    el.textContent = text;
    $('chatMessages').appendChild(el);
    scrollToBottom();
  }

  // ─── SOCKET EVENTS ───────────────────────────────────────────
  socket.on('online_users', ({ users, onlineCount }) => {
    onlineUsers = users;
    updateOnlineUI(onlineCount);
    renderUsersList();
  });

  socket.on('user_joined', ({ userName, onlineCount }) => {
    addSysMsg(`${userName} joined the room`);
    updateOnlineUI(onlineCount);
    if (!onlineUsers.includes(userName)) onlineUsers.push(userName);
    renderUsersList();
  });

  socket.on('user_left', ({ userName, onlineCount }) => {
    addSysMsg(`${userName} left the room`);
    updateOnlineUI(onlineCount);
    onlineUsers = onlineUsers.filter(u => u !== userName);
    renderUsersList();
  });

  socket.on('new_message', (msg) => {
    messages.push(msg);
    renderMessage(msg);
    scrollToBottom();
    if (msg.sender !== myName) playNotif();
  });

  socket.on('message_edited', ({ messageId, newText, editedAt }) => {
    const idx = messages.findIndex(m => m.id === messageId);
    if (idx !== -1) { messages[idx].text = newText; messages[idx].edited = true; }
    const wrap = qs(`[data-id="${messageId}"]`);
    if (wrap) {
      const textEl = wrap.querySelector('.msg-text');
      if (textEl) textEl.textContent = newText;
      const metaEl = wrap.querySelector('.msg-meta');
      if (metaEl && !metaEl.querySelector('.msg-edited')) {
        metaEl.insertAdjacentHTML('beforeend', '<span class="msg-edited">(edited)</span>');
      }
    }
  });

  socket.on('message_deleted', ({ messageId }) => {
    messages = messages.filter(m => m.id !== messageId);
    const wrap = qs(`[data-id="${messageId}"]`);
    if (wrap) wrap.remove();
  });

  socket.on('user_typing', ({ userName }) => {
    typingUsers[userName] = true;
    updateTypingBar();
    clearTimeout(typingUsers[`_t_${userName}`]);
    typingUsers[`_t_${userName}`] = setTimeout(() => {
      delete typingUsers[userName];
      updateTypingBar();
    }, 3000);
  });

  socket.on('user_stop_typing', ({ userName }) => {
    delete typingUsers[userName];
    updateTypingBar();
  });

  socket.on('room_deleted', () => {
    toast('This room has been deleted', 'error');
    setTimeout(() => location.href = '/', 2000);
  });

  socket.on('error_msg', (msg) => { toast(msg, 'error'); });

  function updateTypingBar() {
    const users = Object.keys(typingUsers).filter(k => !k.startsWith('_t_'));
    if (!users.length) { $('typingBar').textContent = ''; return; }
    if (users.length === 1) $('typingBar').textContent = `${users[0]} is typing…`;
    else $('typingBar').textContent = `${users.slice(0, 2).join(', ')} are typing…`;
  }

  // ─── SEND MESSAGE ────────────────────────────────────────────
  function sendMessage() {
    const text = $('msgInput').value.trim();
    if (!text) return;
    socket.emit('send_message', {
      roomCode,
      text,
      replyTo: replyingTo ? replyingTo.id : null
    });
    $('msgInput').value = '';
    $('msgInput').style.height = 'auto';
    cancelReply();
    stopTyping();
  }

  $('sendBtn').addEventListener('click', sendMessage);
  $('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });

  $('msgInput').addEventListener('input', () => {
    // Auto-resize
    $('msgInput').style.height = 'auto';
    $('msgInput').style.height = Math.min($('msgInput').scrollHeight, 140) + 'px';
    // Typing
    if (!isTyping) { isTyping = true; socket.emit('typing_start', { roomCode }); }
    clearTimeout(typingTimer);
    typingTimer = setTimeout(stopTyping, 2000);
  });

  function stopTyping() {
    if (isTyping) { isTyping = false; socket.emit('typing_stop', { roomCode }); }
    clearTimeout(typingTimer);
  }

  // ─── REPLY ──────────────────────────────────────────────────
  function startReply(msg) {
    replyingTo = msg;
    $('replyPreviewText').textContent = `${msg.sender}: ${msg.text.slice(0, 60)}`;
    $('replyPreview').style.display = 'flex';
    $('msgInput').focus();
  }

  function cancelReply() {
    replyingTo = null;
    $('replyPreview').style.display = 'none';
  }

  $('cancelReply').addEventListener('click', cancelReply);

  // ─── CONTEXT MENU ────────────────────────────────────────────
  function showContext(e, msg, isOwn) {
    e.preventDefault();
    contextTarget = msg;
    const menu = $('contextMenu');
    $('ctxEdit').style.display = isOwn ? 'flex' : 'none';
    $('ctxDelete').style.display = isOwn ? 'flex' : 'none';
    menu.style.display = 'block';
    // Position
    const x = Math.min(e.clientX, window.innerWidth - 180);
    const y = Math.min(e.clientY, window.innerHeight - 160);
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
  }

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#contextMenu')) $('contextMenu').style.display = 'none';
  });

  $('ctxReply').addEventListener('click', () => {
    if (contextTarget) startReply(contextTarget);
    $('contextMenu').style.display = 'none';
  });

  $('ctxCopy').addEventListener('click', () => {
    if (contextTarget) copyText(contextTarget.text);
    $('contextMenu').style.display = 'none';
  });

  $('ctxEdit').addEventListener('click', () => {
    if (contextTarget) {
      $('editInput').value = contextTarget.text;
      openModal('modalEdit');
    }
    $('contextMenu').style.display = 'none';
  });

  $('ctxDelete').addEventListener('click', () => {
    if (contextTarget && confirm('Delete this message?')) {
      socket.emit('delete_message', { roomCode, messageId: contextTarget.id });
    }
    $('contextMenu').style.display = 'none';
  });

  $('btnSaveEdit').addEventListener('click', () => {
    const newText = $('editInput').value.trim();
    if (!newText || !contextTarget) return;
    socket.emit('edit_message', { roomCode, messageId: contextTarget.id, newText });
    closeModal('modalEdit');
  });

  // ─── EMOJI PICKER ────────────────────────────────────────────
  const EMOJIS = [
    '😀','😂','😍','🥺','😎','😅','🤔','😭','😊','🙏','👍','❤️',
    '🔥','✨','💯','🎉','🤣','😴','🤯','😱','🥳','😡','💀','👀',
    '🙌','💪','🤝','👏','🫡','😏','🤗','💬','🌟','🚀','💡','🎯',
    '⚡','🌈','🍕','☕','🎮','📱','💻','🔑','🎁','🏆','🌙','☀️'
  ];

  const picker = $('emojiPicker');
  picker.innerHTML = EMOJIS.map(e =>
    `<button class="emoji-btn-item" data-emoji="${e}">${e}</button>`
  ).join('');

  picker.querySelectorAll('.emoji-btn-item').forEach(btn => {
    btn.addEventListener('click', () => {
      $('msgInput').value += btn.dataset.emoji;
      $('msgInput').focus();
      picker.style.display = 'none';
    });
  });

  $('emojiToggle').addEventListener('click', (e) => {
    e.stopPropagation();
    picker.style.display = picker.style.display === 'none' ? 'grid' : 'none';
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#emojiPicker') && !e.target.closest('#emojiToggle')) {
      picker.style.display = 'none';
    }
  });

  // ─── SIDEBAR TOGGLE ──────────────────────────────────────────
  let overlayEl;
  function openSidebar() {
    $('chatSidebar').classList.add('open');
    if (!overlayEl) {
      overlayEl = document.createElement('div');
      overlayEl.className = 'sidebar-overlay';
      document.body.appendChild(overlayEl);
      overlayEl.addEventListener('click', closeSidebar);
    }
    overlayEl.classList.add('open');
  }
  function closeSidebar() {
    $('chatSidebar').classList.remove('open');
    if (overlayEl) overlayEl.classList.remove('open');
  }

  $('sidebarToggle').addEventListener('click', openSidebar);
  $('sidebarClose').addEventListener('click', closeSidebar);
}
