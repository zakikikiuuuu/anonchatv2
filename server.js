const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// ─── CONFIG ───────────────────────────────────────────────
const PORT               = process.env.PORT || 3000;
const MAX_USERS_PER_ROOM = 50;
const ROOMS_FILE         = path.join(__dirname, 'rooms.json');
const CONFIG_FILE        = path.join(__dirname, 'config.json');
const SALT_ROUNDS        = 10;
const ADMIN_TOKEN_TTL    = 60 * 60 * 1000; // 1 jam

// ─── CONFIG FILE ──────────────────────────────────────────
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
  catch { return {
    adminPasswordHash: null,
    adminPasswordPlain: process.env.ADMIN_PASSWORD || 'admin123',
    wordBlacklist: [],
    bannedNames: [],
    pinnedRooms: [],
    broadcastHistory: []
  }; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// ─── ADMIN SESSIONS & LOG ─────────────────────────────────
const adminSessions = {};
const adminLog = [];

function generateToken() { return crypto.randomBytes(32).toString('hex'); }

function isValidAdmin(req) {
  const token = req.headers['x-admin-token'] || req.query.token;
  if (!token || !adminSessions[token]) return false;
  if (Date.now() - adminSessions[token].createdAt > ADMIN_TOKEN_TTL) {
    delete adminSessions[token]; return false;
  }
  return true;
}

function logAction(action, detail) {
  adminLog.unshift({ action, detail, time: new Date().toISOString() });
  if (adminLog.length > 1000) adminLog.pop();
}

function requireAdmin(req, res, next) {
  if (!isValidAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

// ─── HELPERS ──────────────────────────────────────────────
function loadRooms() {
  try { return JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8')); }
  catch { return {}; }
}
function saveRooms(rooms) {
  fs.writeFileSync(ROOMS_FILE, JSON.stringify(rooms, null, 2));
}
function generateRoomCode() { return crypto.randomBytes(4).toString('hex').toUpperCase(); }
function generateMessageId() { return crypto.randomBytes(8).toString('hex'); }

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
            .replace(/"/g,'&quot;').replace(/'/g,'&#x27;').trim().slice(0,2000);
}
function sanitizeName(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/[<>"'&]/g,'').trim().slice(0,50);
}

function filterBlacklist(text) {
  const cfg = loadConfig();
  let filtered = text;
  (cfg.wordBlacklist || []).forEach(word => {
    if (!word) return;
    const re = new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'), 'gi');
    filtered = filtered.replace(re, '***');
  });
  return filtered;
}

const roomOnlineUsers = {};
function getOnlineCount(roomCode) {
  return Object.keys(roomOnlineUsers[roomCode] || {}).length;
}

// ─── EXPRESS ──────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Public API ──────────────────────────────────────────
app.get('/api/rooms', (req, res) => {
  const rooms = loadRooms();
  const cfg = loadConfig();
  const search = (req.query.search || '').toLowerCase();
  const filter = req.query.filter || 'all';
  const pinned = cfg.pinnedRooms || [];
  const list = Object.values(rooms)
    .filter(r => r.roomType !== 'private')
    .filter(r => filter === 'all' ? true : r.roomType === filter)
    .filter(r => !search ? true :
      r.roomName.toLowerCase().includes(search) ||
      r.roomCode.toLowerCase().includes(search) ||
      r.ownerName.toLowerCase().includes(search))
    .map(r => ({
      roomCode: r.roomCode, roomName: r.roomName, roomType: r.roomType,
      ownerName: r.ownerName, createdAt: r.createdAt, lastActivity: r.lastActivity,
      totalMessages: r.totalMessages, onlineUsers: getOnlineCount(r.roomCode),
      hasPassword: !!r.passwordHash, pinned: pinned.includes(r.roomCode),
      announcement: r.announcement || null
    }))
    .sort((a,b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      return new Date(b.lastActivity) - new Date(a.lastActivity);
    });
  res.json({ rooms: list });
});

app.get('/api/stats', (req, res) => {
  const rooms = loadRooms();
  const all = Object.values(rooms);
  let totalMessages=0, totalOnline=0, publicCount=0, protectedCount=0, privateCount=0;
  all.forEach(r => {
    totalMessages += r.totalMessages || 0;
    totalOnline  += getOnlineCount(r.roomCode);
    if (r.roomType==='public') publicCount++;
    else if (r.roomType==='protected') protectedCount++;
    else if (r.roomType==='private') privateCount++;
  });
  res.json({ totalRooms: all.length, totalOnline, totalMessages, publicCount, protectedCount, privateCount });
});

app.post('/api/rooms/create', async (req, res) => {
  const { userName, roomName, roomType, password } = req.body;
  if (!userName||!roomName||!roomType) return res.status(400).json({ error:'Missing required fields' });
  if (!['public','protected','private'].includes(roomType)) return res.status(400).json({ error:'Invalid room type' });
  if (roomType==='protected'&&!password) return res.status(400).json({ error:'Protected room requires a password' });
  const cfg = loadConfig();
  const cleanUser = sanitizeName(userName);
  const cleanName = sanitizeName(roomName);
  if (!cleanUser||!cleanName) return res.status(400).json({ error:'Invalid name' });
  // Check banned name
  if ((cfg.bannedNames||[]).some(b => b.toLowerCase() === cleanUser.toLowerCase()))
    return res.status(403).json({ error:'This username is banned' });
  const rooms = loadRooms();
  let roomCode;
  do { roomCode = generateRoomCode(); } while (rooms[roomCode]);
  let passwordHash = null;
  if (password) passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  const now = new Date().toISOString();
  rooms[roomCode] = { roomCode, roomName:cleanName, roomType, passwordHash, ownerName:cleanUser,
    createdAt:now, lastActivity:now, onlineUsers:0, totalMessages:0, messages:[], announcement:null };
  saveRooms(rooms);
  res.json({ roomCode, roomName:cleanName, roomType });
});

app.post('/api/rooms/join', async (req, res) => {
  const { roomCode, password } = req.body;
  const rooms = loadRooms();
  const room = rooms[roomCode];
  if (!room) return res.status(404).json({ error:'Room not found' });
  if (room.passwordHash) {
    if (!password) return res.status(401).json({ error:'Password required', needsPassword:true });
    const match = await bcrypt.compare(password, room.passwordHash);
    if (!match) return res.status(401).json({ error:'Wrong password', needsPassword:true });
  }
  res.json({ roomCode:room.roomCode, roomName:room.roomName, roomType:room.roomType,
    ownerName:room.ownerName, createdAt:room.createdAt, totalMessages:room.totalMessages,
    hasPassword:!!room.passwordHash, announcement:room.announcement||null });
});

app.get('/api/rooms/:code', (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  res.json({ roomCode:room.roomCode, roomName:room.roomName, roomType:room.roomType,
    ownerName:room.ownerName, createdAt:room.createdAt, lastActivity:room.lastActivity,
    totalMessages:room.totalMessages, hasPassword:!!room.passwordHash,
    messages:room.messages.slice(-200), onlineUsers:getOnlineCount(room.roomCode),
    announcement:room.announcement||null });
});

app.delete('/api/rooms/:code', (req, res) => {
  const rooms = loadRooms();
  if (!rooms[req.params.code]) return res.status(404).json({ error:'Room not found' });
  delete rooms[req.params.code];
  saveRooms(rooms);
  io.to(req.params.code).emit('room_deleted');
  res.json({ success:true });
});

// ── ADMIN API ────────────────────────────────────────────

app.post('/api/admin/login', async (req, res) => {
  const { password } = req.body;
  if (!password) return res.status(400).json({ error:'Password required' });
  const cfg = loadConfig();
  let valid = false;
  if (cfg.adminPasswordHash) {
    valid = await bcrypt.compare(password, cfg.adminPasswordHash);
  } else {
    valid = password === (cfg.adminPasswordPlain || process.env.ADMIN_PASSWORD || 'admin123');
  }
  if (!valid) {
    logAction('LOGIN_FAILED', 'Wrong password attempt');
    return res.status(401).json({ error:'Wrong password' });
  }
  const token = generateToken();
  adminSessions[token] = { createdAt: Date.now() };
  logAction('LOGIN', 'Admin logged in');
  res.json({ token });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const token = req.headers['x-admin-token'];
  delete adminSessions[token];
  logAction('LOGOUT', 'Admin logged out');
  res.json({ success: true });
});

// CHANGE PASSWORD
app.post('/api/admin/change-password', requireAdmin, async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error:'Password minimal 6 karakter' });
  const cfg = loadConfig();
  cfg.adminPasswordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  cfg.adminPasswordPlain = null;
  saveConfig(cfg);
  logAction('CHANGE_PASSWORD', 'Admin password changed');
  res.json({ success:true });
});

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const all = Object.values(rooms);
  let totalMessages=0, totalOnline=0, publicCount=0, protectedCount=0, privateCount=0;
  all.forEach(r => {
    totalMessages += r.totalMessages || 0;
    totalOnline  += getOnlineCount(r.roomCode);
    if (r.roomType==='public') publicCount++;
    else if (r.roomType==='protected') protectedCount++;
    else if (r.roomType==='private') privateCount++;
  });
  const totalSocketConnections = io.sockets.sockets.size;
  res.json({ totalRooms:all.length, totalOnline, totalMessages,
    publicCount, protectedCount, privateCount, totalSocketConnections });
});

app.get('/api/admin/rooms', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const cfg = loadConfig();
  const search = (req.query.search || '').toLowerCase();
  const filter = req.query.filter || 'all';
  const pinned = cfg.pinnedRooms || [];
  const list = Object.values(rooms)
    .filter(r => filter === 'all' ? true : r.roomType === filter)
    .filter(r => !search ? true :
      r.roomName.toLowerCase().includes(search) ||
      r.roomCode.toLowerCase().includes(search) ||
      r.ownerName.toLowerCase().includes(search))
    .map(r => ({
      roomCode: r.roomCode, roomName: r.roomName, roomType: r.roomType,
      ownerName: r.ownerName, createdAt: r.createdAt, lastActivity: r.lastActivity,
      totalMessages: r.totalMessages, onlineUsers: getOnlineCount(r.roomCode),
      hasPassword: !!r.passwordHash, messageCount: r.messages.length,
      pinned: pinned.includes(r.roomCode), announcement: r.announcement || null
    }))
    .sort((a,b) => {
      if (a.pinned && !b.pinned) return -1;
      if (!a.pinned && b.pinned) return 1;
      return new Date(b.lastActivity) - new Date(a.lastActivity);
    });
  res.json({ rooms: list });
});

// EDIT ROOM
app.patch('/api/admin/rooms/:code', requireAdmin, async (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  const { roomName, roomType, newPassword, clearPassword, maxUsers } = req.body;
  if (roomName) room.roomName = sanitizeName(roomName) || room.roomName;
  if (roomType && ['public','protected','private'].includes(roomType)) room.roomType = roomType;
  if (clearPassword) room.passwordHash = null;
  if (newPassword) room.passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  if (maxUsers && Number.isInteger(maxUsers) && maxUsers > 0) room.maxUsers = maxUsers;
  saveRooms(rooms);
  logAction('EDIT_ROOM', `Edited room "${room.roomName}" (${req.params.code})`);
  io.to(req.params.code).emit('room_updated', { roomName: room.roomName, roomType: room.roomType });
  res.json({ success:true });
});

// SET ANNOUNCEMENT
app.post('/api/admin/rooms/:code/announcement', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  const { text } = req.body;
  room.announcement = text ? sanitize(text) : null;
  saveRooms(rooms);
  logAction('SET_ANNOUNCEMENT', `Set announcement for "${room.roomName}": ${text||'(cleared)'}`);
  io.to(req.params.code).emit('announcement_update', { announcement: room.announcement });
  res.json({ success:true });
});

// TOGGLE PIN ROOM
app.post('/api/admin/rooms/:code/pin', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  const code = req.params.code;
  const rooms = loadRooms();
  if (!rooms[code]) return res.status(404).json({ error:'Room not found' });
  const idx = (cfg.pinnedRooms||[]).indexOf(code);
  if (idx === -1) { cfg.pinnedRooms = [...(cfg.pinnedRooms||[]), code]; }
  else { cfg.pinnedRooms.splice(idx, 1); }
  saveConfig(cfg);
  const isPinned = (cfg.pinnedRooms||[]).includes(code);
  logAction('PIN_ROOM', `${isPinned?'Pinned':'Unpinned'} room ${code}`);
  res.json({ success:true, pinned: isPinned });
});

app.get('/api/admin/rooms/:code/messages', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  const search = (req.query.search || '').toLowerCase();
  let messages = room.messages;
  if (search) messages = messages.filter(m =>
    m.text.toLowerCase().includes(search) ||
    (m.sender||'').toLowerCase().includes(search)
  );
  res.json({ roomName: room.roomName, roomCode: room.roomCode, messages });
});

// SEARCH ALL MESSAGES
app.get('/api/admin/messages/search', requireAdmin, (req, res) => {
  const keyword = (req.query.q || '').toLowerCase();
  if (!keyword) return res.json({ results: [] });
  const rooms = loadRooms();
  const results = [];
  Object.values(rooms).forEach(room => {
    room.messages.forEach(m => {
      if (m.text.toLowerCase().includes(keyword) || (m.sender||'').toLowerCase().includes(keyword)) {
        results.push({ ...m, roomCode: room.roomCode, roomName: room.roomName });
      }
    });
  });
  results.sort((a,b) => new Date(b.timestamp)-new Date(a.timestamp));
  res.json({ results: results.slice(0,200), total: results.length });
});

app.delete('/api/admin/rooms/:code', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  logAction('DELETE_ROOM', `Deleted room "${room.roomName}" (${req.params.code})`);
  delete rooms[req.params.code];
  saveRooms(rooms);
  io.to(req.params.code).emit('room_deleted');
  res.json({ success:true });
});

app.delete('/api/admin/rooms/:code/messages', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  logAction('CLEAR_MESSAGES', `Cleared all messages in "${room.roomName}" (${req.params.code})`);
  room.messages = [];
  room.totalMessages = 0;
  saveRooms(rooms);
  io.to(req.params.code).emit('messages_cleared');
  res.json({ success:true });
});

app.delete('/api/admin/rooms/:code/messages/:msgId', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const room = rooms[req.params.code];
  if (!room) return res.status(404).json({ error:'Room not found' });
  const idx = room.messages.findIndex(m => m.id === req.params.msgId);
  if (idx === -1) return res.status(404).json({ error:'Message not found' });
  const [deleted] = room.messages.splice(idx, 1);
  room.totalMessages = Math.max(0, (room.totalMessages||1) - 1);
  saveRooms(rooms);
  logAction('DELETE_MESSAGE', `Deleted msg by "${deleted.sender}" in room "${room.roomName}"`);
  io.to(req.params.code).emit('message_deleted', { messageId: req.params.msgId });
  res.json({ success:true });
});

app.post('/api/admin/rooms/:code/kick', requireAdmin, (req, res) => {
  const { userName } = req.body;
  if (!userName) return res.status(400).json({ error:'userName required' });
  const roomUsers = roomOnlineUsers[req.params.code] || {};
  let kicked = 0;
  Object.entries(roomUsers).forEach(([sid, u]) => {
    if (u.name === userName) {
      io.to(sid).emit('kicked', { reason: 'You were removed by admin' });
      const sock = io.sockets.sockets.get(sid);
      if (sock) sock.disconnect(true);
      kicked++;
    }
  });
  logAction('KICK_USER', `Kicked "${userName}" from room ${req.params.code}`);
  res.json({ success:true, kicked });
});

// BAN USER
app.post('/api/admin/ban', requireAdmin, (req, res) => {
  const { userName } = req.body;
  if (!userName) return res.status(400).json({ error:'userName required' });
  const cfg = loadConfig();
  if (!(cfg.bannedNames||[]).some(b => b.toLowerCase()===userName.toLowerCase())) {
    cfg.bannedNames = [...(cfg.bannedNames||[]), userName];
    saveConfig(cfg);
  }
  // Kick from all rooms
  let kicked = 0;
  Object.entries(roomOnlineUsers).forEach(([roomCode, users]) => {
    Object.entries(users).forEach(([sid, u]) => {
      if (u.name.toLowerCase() === userName.toLowerCase()) {
        io.to(sid).emit('kicked', { reason: 'You have been banned by admin' });
        const sock = io.sockets.sockets.get(sid);
        if (sock) sock.disconnect(true);
        kicked++;
      }
    });
  });
  logAction('BAN_USER', `Banned user "${userName}" (kicked ${kicked} connection(s))`);
  res.json({ success:true, kicked });
});

app.delete('/api/admin/ban/:userName', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  cfg.bannedNames = (cfg.bannedNames||[]).filter(b => b.toLowerCase() !== req.params.userName.toLowerCase());
  saveConfig(cfg);
  logAction('UNBAN_USER', `Unbanned user "${req.params.userName}"`);
  res.json({ success:true });
});

app.get('/api/admin/bans', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  res.json({ bannedNames: cfg.bannedNames || [] });
});

// WORD BLACKLIST
app.get('/api/admin/blacklist', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  res.json({ wordBlacklist: cfg.wordBlacklist || [] });
});
app.post('/api/admin/blacklist', requireAdmin, (req, res) => {
  const { words } = req.body;
  if (!Array.isArray(words)) return res.status(400).json({ error:'words must be array' });
  const cfg = loadConfig();
  cfg.wordBlacklist = words.filter(w => typeof w === 'string' && w.trim()).map(w => w.trim());
  saveConfig(cfg);
  logAction('UPDATE_BLACKLIST', `Updated word blacklist (${cfg.wordBlacklist.length} words)`);
  res.json({ success:true });
});

// BROADCAST
app.post('/api/admin/broadcast', requireAdmin, (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error:'message required' });
  const clean = sanitize(message);
  const payload = { text: clean, timestamp: new Date().toISOString(), from: 'ADMIN' };
  io.emit('admin_broadcast', payload);
  const cfg = loadConfig();
  cfg.broadcastHistory = [payload, ...(cfg.broadcastHistory||[])].slice(0,50);
  saveConfig(cfg);
  logAction('BROADCAST', `Sent broadcast: "${clean.slice(0,80)}"`);
  res.json({ success:true });
});

app.get('/api/admin/broadcast-history', requireAdmin, (req, res) => {
  const cfg = loadConfig();
  res.json({ history: cfg.broadcastHistory || [] });
});

// EXPORT DATA
app.get('/api/admin/export/rooms', requireAdmin, (req, res) => {
  const rooms = loadRooms();
  const data = Object.values(rooms).map(r => ({
    roomCode: r.roomCode, roomName: r.roomName, roomType: r.roomType,
    ownerName: r.ownerName, createdAt: r.createdAt, lastActivity: r.lastActivity,
    totalMessages: r.totalMessages, messageCount: r.messages.length
  }));
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename=rooms-export.json');
  res.json(data);
});

app.get('/api/admin/export/log', requireAdmin, (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename=admin-log.json');
  res.json(adminLog);
});

app.get('/api/admin/online', requireAdmin, (req, res) => {
  const result = [];
  Object.entries(roomOnlineUsers).forEach(([roomCode, users]) => {
    Object.values(users).forEach(u => {
      result.push({ roomCode, userName: u.name, joinedAt: u.joinedAt });
    });
  });
  res.json({ users: result, total: result.length });
});

app.get('/api/admin/log', requireAdmin, (req, res) => {
  const filter = req.query.filter || '';
  let log = adminLog;
  if (filter) log = log.filter(l => l.action.includes(filter.toUpperCase()) || l.detail.toLowerCase().includes(filter.toLowerCase()));
  res.json({ log });
});

// ─── SOCKET.IO ────────────────────────────────────────────
io.on('connection', (socket) => {

  socket.on('join_room', ({ roomCode, userName }) => {
    const rooms = loadRooms();
    const room = rooms[roomCode];
    if (!room) { socket.emit('error_msg','Room not found'); return; }
    const cfg = loadConfig();
    const cleanUser = sanitizeName(userName) || 'Anonymous';
    // Check ban
    if ((cfg.bannedNames||[]).some(b => b.toLowerCase() === cleanUser.toLowerCase())) {
      socket.emit('error_msg','You are banned from this server');
      socket.disconnect(true);
      return;
    }
    const maxU = room.maxUsers || MAX_USERS_PER_ROOM;
    const online = getOnlineCount(roomCode);
    if (online >= maxU) { socket.emit('error_msg','Room is full'); return; }
    if (!roomOnlineUsers[roomCode]) roomOnlineUsers[roomCode] = {};
    roomOnlineUsers[roomCode][socket.id] = { name:cleanUser, joinedAt:new Date().toISOString() };
    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    socket.data.userName = cleanUser;
    socket.to(roomCode).emit('user_joined', { userName:cleanUser, onlineCount:getOnlineCount(roomCode) });
    socket.emit('online_users', {
      users: Object.values(roomOnlineUsers[roomCode]).map(u=>u.name),
      onlineCount: getOnlineCount(roomCode)
    });
    io.emit('lobby_update', { roomCode, onlineUsers:getOnlineCount(roomCode) });
  });

  socket.on('send_message', ({ roomCode, text, replyTo }) => {
    if (!text||typeof text!=='string') return;
    const clean = filterBlacklist(sanitize(text)); if (!clean) return;
    const rooms = loadRooms(); const room = rooms[roomCode]; if (!room) return;
    const msg = { id:generateMessageId(), sender:socket.data.userName||'Anonymous',
      text:clean, timestamp:new Date().toISOString(), edited:false, replyTo:replyTo||null };
    room.messages.push(msg);
    room.totalMessages = (room.totalMessages||0)+1;
    room.lastActivity = msg.timestamp;
    if (room.messages.length>1000) room.messages = room.messages.slice(-1000);
    saveRooms(rooms);
    io.to(roomCode).emit('new_message', msg);
    io.emit('lobby_stat_update', { roomCode, totalMessages:room.totalMessages, lastActivity:room.lastActivity });
  });

  socket.on('edit_message', ({ roomCode, messageId, newText }) => {
    if (!newText||typeof newText!=='string') return;
    const clean = filterBlacklist(sanitize(newText)); if (!clean) return;
    const rooms = loadRooms(); const room = rooms[roomCode]; if (!room) return;
    const msg = room.messages.find(m=>m.id===messageId&&m.sender===socket.data.userName);
    if (!msg) return;
    msg.text=clean; msg.edited=true; msg.editedAt=new Date().toISOString();
    room.lastActivity=msg.editedAt;
    saveRooms(rooms);
    io.to(roomCode).emit('message_edited',{messageId,newText:clean,editedAt:msg.editedAt});
  });

  socket.on('delete_message', ({ roomCode, messageId }) => {
    const rooms = loadRooms(); const room = rooms[roomCode]; if (!room) return;
    const idx = room.messages.findIndex(m=>m.id===messageId&&m.sender===socket.data.userName);
    if (idx===-1) return;
    room.messages.splice(idx,1);
    room.totalMessages = Math.max(0,(room.totalMessages||1)-1);
    saveRooms(rooms);
    io.to(roomCode).emit('message_deleted',{messageId});
  });

  socket.on('typing_start', ({ roomCode }) => {
    socket.to(roomCode).emit('user_typing',{userName:socket.data.userName});
  });
  socket.on('typing_stop', ({ roomCode }) => {
    socket.to(roomCode).emit('user_stop_typing',{userName:socket.data.userName});
  });

  socket.on('disconnect', () => {
    const { roomCode, userName } = socket.data||{};
    if (!roomCode||!roomOnlineUsers[roomCode]) return;
    delete roomOnlineUsers[roomCode][socket.id];
    if (Object.keys(roomOnlineUsers[roomCode]).length===0) delete roomOnlineUsers[roomCode];
    socket.to(roomCode).emit('user_left',{userName:userName||'Someone',onlineCount:getOnlineCount(roomCode)});
    io.emit('lobby_update',{roomCode,onlineUsers:getOnlineCount(roomCode)});
  });
});

server.listen(PORT, () => {
  const cfg = loadConfig();
  const pw = cfg.adminPasswordHash ? '(hashed)' : (cfg.adminPasswordPlain || process.env.ADMIN_PASSWORD || 'admin123');
  console.log(`\n🚀 Anonymous Chat  →  http://localhost:${PORT}`);
  console.log(`🔐 Admin Panel     →  http://localhost:${PORT}/admin.html`);
  console.log(`🔑 Admin Password  →  ${pw}\n`);
});
