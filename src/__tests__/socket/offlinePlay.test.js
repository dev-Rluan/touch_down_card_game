// 연결 끊김 처리: 대기실 내보내기(방장), 게임 중 자동 진행, 게임 끝난 뒤 유예
process.env.AUTO_PLAY_DELAY_MS = '0';
process.env.DISCONNECT_GRACE_WAITING_MS = '60000';

// ── 메모리 Redis (명령 호출 기록 포함) ─────────────────────────────────────────
const mockStore = { kv: new Map(), hash: new Map(), set: new Map() };
const mockCalls = [];
const mockRedis = {};
const mockTrack = (name, fn) => {
  mockRedis[name] = async (...args) => { mockCalls.push(name); return fn(...args); };
};
mockTrack('get', (k) => (mockStore.kv.has(k) ? mockStore.kv.get(k) : null));
mockTrack('set', (k, v) => { mockStore.kv.set(k, v); return 'OK'; });
mockTrack('del', (k) => { const keys = Array.isArray(k) ? k : [k]; let n = 0; keys.forEach(x => { n += +mockStore.kv.delete(x) + +mockStore.hash.delete(x) + +mockStore.set.delete(x); }); return n; });
mockTrack('exists', (k) => +(mockStore.kv.has(k) || mockStore.hash.has(k)));
mockTrack('hGet', (k, f) => (mockStore.hash.get(k) || {})[f] ?? null);
mockTrack('hSet', (k, f, v) => { const h = mockStore.hash.get(k) || {}; if (typeof f === 'object') Object.assign(h, f); else h[f] = v; mockStore.hash.set(k, h); return 1; });
mockTrack('hDel', (k, f) => { const h = mockStore.hash.get(k) || {}; delete h[f]; return 1; });
mockTrack('hGetAll', (k) => mockStore.hash.get(k) || {});
mockTrack('sAdd', (k, m) => { const s = mockStore.set.get(k) || new Set(); s.add(m); mockStore.set.set(k, s); return 1; });
mockTrack('sRem', (k, m) => { (mockStore.set.get(k) || new Set()).delete(m); return 1; });
mockTrack('sMembers', (k) => [...(mockStore.set.get(k) || [])]);
mockTrack('mGet', (keys) => keys.map(k => (mockStore.kv.has(k) ? mockStore.kv.get(k) : null)));

jest.mock('../../config/redisClient', () => ({
  ensureRedisConnection: jest.fn(() => Promise.resolve(mockRedis)),
}));

const userService = require('../../services/userServices');
const roomService = require('../../services/roomService');
const gameService = require('../../services/gameService');
const registerGameEvents = require('../../socket/gameEvents');
const registerRoomEvents = require('../../socket/roomEvents');

// ── 가짜 소켓/io ──────────────────────────────────────────────────────────────
const registerUserEvents = require('../../socket/userEvents');
const disconnectGrace = require('../../socket/disconnectGrace');
const { limiters } = require('../../utils/socketRateLimiter');

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

function makeIo() {
  const emitted = [];
  return {
    emitted,
    to: (target) => ({ emit: (event, payload) => emitted.push({ to: target, event, payload }) }),
    sockets: { sockets: new Map() },
  };
}
function makeSocket(id, io) {
  const handlers = {};
  const own = [];
  const rooms = new Set([id]);
  const socket = {
    id,
    connected: true,
    rooms,
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (event, payload) => own.push({ event, payload }),
    to: (target) => ({ emit: (event, payload) => io.emitted.push({ to: target, event, payload, from: id }) }),
    join: (r) => rooms.add(r),
    leave: (r) => rooms.delete(r),
    own,
    fire: (ev, ...args) => handlers[ev](...args),
    // 실제 Socket.IO 처럼 끊기면 목록에서 빠진 뒤 disconnect 이벤트가 온다
    drop: (reason = 'transport close') => {
      socket.connected = false;
      io.sockets.sockets.delete(id);
      return handlers.disconnect(reason);
    },
  };
  io.sockets.sockets.set(id, socket);
  registerUserEvents(socket, io);
  registerGameEvents(socket, io);
  registerRoomEvents(socket, io);
  return socket;
}

async function setupRoom(playerCount, { start = false } = {}) {
  const io = makeIo();
  const ids = Array.from({ length: playerCount }, (_, i) => `sock${i}`);
  const sockets = ids.map(id => makeSocket(id, io));
  await tick(); // userEvents 의 connectUser
  const room = await roomService.createRoom(ids[0], `테스트방-${Math.random()}`, playerCount);
  for (const id of ids.slice(1)) await roomService.joinRoom(id, room.id);
  if (start) await gameService.startGame(room.id);
  const byId = Object.fromEntries(sockets.map(s => [s.id, s]));
  return { io, byId, roomId: room.id, load: () => roomService.getRoomById(room.id) };
}

beforeEach(() => {
  mockStore.kv.clear(); mockStore.hash.clear(); mockStore.set.clear();
  ['sock0', 'sock1', 'sock2'].forEach(id => {
    disconnectGrace.cancel(id);
    Object.values(limiters).forEach(l => l.reset(id));
  });
});

describe('대기실: 연결 끊김과 방장 내보내기', () => {
  test('끊겨도 자리는 남고 연결 끊김으로 표시된다', async () => {
    const { io, byId, load } = await setupRoom(2);
    await byId.sock1.drop();
    expect((await load()).users.map(u => u.id)).toEqual(['sock0', 'sock1']);
    expect(disconnectGrace.isOffline('sock1')).toBe(true);
    expect(disconnectGrace.isPending('sock1')).toBe(true);
    expect(io.emitted.find(e => e.event === 'playerConnection').payload).toEqual({ id: 'sock1', connected: false });
  });

  test('방장은 끊긴 사람을 내보낼 수 있다 (자리·유저 정보 정리, 유예 취소)', async () => {
    const { io, byId, roomId, load } = await setupRoom(3);
    await byId.sock2.drop();
    io.emitted.length = 0;
    await byId.sock0.fire('kickPlayer', 'sock2');

    expect((await load()).users.map(u => u.id)).toEqual(['sock0', 'sock1']);
    expect(disconnectGrace.isOffline('sock2')).toBe(false);
    expect(disconnectGrace.isPending('sock2')).toBe(false);
    expect(await userService.getUserName('sock2')).toBeNull();
    const left = io.emitted.find(e => e.event === 'leaveUser');
    expect(left.to).toBe(roomId);
    expect(left.payload.kicked).toEqual({ id: 'sock2', name: expect.any(String) });
  });

  test('연결된 사람을 내보내면 로비로 보내고 kicked 를 받는다', async () => {
    const { byId, roomId, load } = await setupRoom(2);
    byId.sock1.join(roomId);
    await byId.sock0.fire('kickPlayer', 'sock1');

    expect((await load()).users.map(u => u.id)).toEqual(['sock0']);
    expect(byId.sock1.own.find(e => e.event === 'kicked')).toBeTruthy();
    expect(byId.sock1.rooms.has(roomId)).toBe(false);
    expect(byId.sock1.rooms.has('lobby')).toBe(true);
    expect(await userService.getUserRoom('sock1')).toBeFalsy();
  });

  test('방장이 아니면 내보낼 수 없다', async () => {
    const { byId, load } = await setupRoom(3);
    await byId.sock1.fire('kickPlayer', 'sock2');
    expect(byId.sock1.own.find(e => e.event === 'kickError').payload).toBe('방장만 내보낼 수 있습니다.');
    expect((await load()).users).toHaveLength(3);
  });

  test('게임 중에는 내보낼 수 없다', async () => {
    const { byId, load } = await setupRoom(2, { start: true });
    await byId.sock0.fire('kickPlayer', 'sock1');
    expect(byId.sock0.own.find(e => e.event === 'kickError').payload).toBe('게임 중에는 내보낼 수 없습니다.');
    expect((await load()).users).toHaveLength(2);
  });

  test('끊긴 사람이 있으면 모두 준비해도 게임이 시작되지 않는다', async () => {
    const { io, byId, load } = await setupRoom(2);
    await byId.sock0.fire('ready');
    await byId.sock1.fire('ready');
    await byId.sock1.drop();
    io.emitted.length = 0;
    // 남은 사람이 준비를 다시 눌러도
    await byId.sock0.fire('ready');
    await byId.sock0.fire('ready');
    expect(io.emitted.find(e => e.event === 'gameCountdownStart')).toBeUndefined();
    expect((await load()).status).toBe('waiting');
  });
});

describe('게임 중 연결 끊김: 자동 진행', () => {
  test('끊긴 사람은 방에 남고 정리 타이머 없이 연결 끊김 상태가 된다', async () => {
    const { byId, load } = await setupRoom(3, { start: true });
    await byId.sock2.drop();
    expect((await load()).users).toHaveLength(3);
    expect(disconnectGrace.isOffline('sock2')).toBe(true);
    expect(disconnectGrace.isPending('sock2')).toBe(false);
  });

  test('끊긴 사람 차례가 오면 서버가 대신 카드를 낸다', async () => {
    const { io, byId, load } = await setupRoom(3, { start: true });
    const room = await load();
    const offlineId = room.users[room.gameState.currentTurn].id;
    const before = room.users.find(u => u.id === offlineId).cardPack.length;
    await byId[offlineId].drop();
    await tick(20);

    const auto = io.emitted.find(e => e.event === 'cardPlayed' && e.payload.playerId === offlineId);
    expect(auto.payload.auto).toBe(true);
    const after = await load();
    expect(after.users.find(u => u.id === offlineId).cardPack).toHaveLength(before - 1);
    expect(after.users[after.gameState.currentTurn].id).not.toBe(offlineId);
  });

  test('다른 사람이 카드를 내서 끊긴 사람 차례가 되면 이어서 자동으로 낸다', async () => {
    const { io, byId, load } = await setupRoom(2, { start: true });
    const room = await load();
    const current = room.users[room.gameState.currentTurn].id;
    const other = room.users.find(u => u.id !== current).id;
    await byId[other].drop();
    await byId[current].fire('playCard', 0);
    await tick(20);

    expect(io.emitted.some(e => e.event === 'cardPlayed' && e.payload.playerId === other && e.payload.auto)).toBe(true);
    const after = await load();
    expect(after.users[after.gameState.currentTurn].id).toBe(current);
  });

  test('돌아오면 자동 진행이 멈춘다', async () => {
    const { io, byId, load } = await setupRoom(2, { start: true });
    const room = await load();
    const current = room.users[room.gameState.currentTurn].id;
    const other = room.users.find(u => u.id !== current).id;
    await byId[other].drop();
    disconnectGrace.cancel(other); // 같은 ID 로 복구됨
    await byId[current].fire('playCard', 0);
    await tick(20);
    expect(io.emitted.some(e => e.event === 'cardPlayed' && e.payload.playerId === other)).toBe(false);
  });

  test('게임이 끝나도 돌아오지 않았으면 대기실 유예가 시작된다', async () => {
    const { byId, load } = await setupRoom(2, { start: true });
    const room = await load();
    const current = room.users[room.gameState.currentTurn].id;
    const other = room.users.find(u => u.id !== current).id;
    // 차례인 사람의 카드를 1장으로 만들어, 내는 순간 게임이 끝나게 한다
    room.users.find(u => u.id === current).cardPack.splice(1);
    await roomService.saveRoomState(room, { reindex: false });
    await byId[other].drop();
    await byId[current].fire('playCard', 0);

    expect((await load()).status).toBe('waiting');
    expect(disconnectGrace.isOffline(other)).toBe(true);
    expect(disconnectGrace.isPending(other)).toBe(true);
  });

  test('직접 나간 경우(탭 닫기)는 기다리지 않고 바로 방에서 뺀다', async () => {
    const { byId, load } = await setupRoom(3, { start: true });
    await byId.sock2.drop('client namespace disconnect');
    await tick(20);
    expect((await load()).users.map(u => u.id)).not.toContain('sock2');
    expect(disconnectGrace.isOffline('sock2')).toBe(false);
  });
});
