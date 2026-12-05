/**
 * 방 관리 관련 Socket.IO 이벤트 핸들러
 */
const roomService = require('../services/roomService');
const userService = require('../services/userServices');
const { clearGameCountdown } = require('../utils/gameCountdown');
const { limiters } = require('../utils/socketRateLimiter');
const { withRoomLock } = require('../utils/roomLock');
const { syncGameAfterLeave } = require('./leaveSync');
const disconnectGrace = require('./disconnectGrace');
const { toPublicRoom, toPublicRooms, toPublicUser, toPublicUsers } = require('../utils/publicView');

/**
 * 방 관리 관련 이벤트 핸들러 등록
 * @param {Socket} socket - Socket.IO Socket Instance
 * @param {Server} io - Socket.IO Server Instance
 */
const userLockKey = socket => `user:${socket.id}`;

module.exports = function(socket, io) {
  /**
   * 방 생성 이벤트
   */
  socket.on('createRoom', async (roomName, maxCnt, isPrivate) => {
    if (!limiters.roomAction.allow(socket.id)) {
      socket.emit('createRoomError', '요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.');
      return;
    }
    try {
      console.log(`[Room] 방 생성 요청 - 이름: ${roomName}, 최대인원: ${maxCnt}`);

      // 같은 사람의 만들기/입장은 한 줄로: 연달아 보내면 "이미 다른 방" 검사를 둘 다 통과해 두 방에 들어갔다
      const room = await withRoomLock(userLockKey(socket), () => roomService.createRoom(socket.id, roomName, maxCnt, isPrivate));
      socket.leave('lobby');  // 방 생성 → 로비 룸 탈퇴
      socket.join(room.id);
      socket.emit('roomCreated', toPublicRoom(room));

      const rooms = await roomService.getWaitingRooms();
      io.to('lobby').emit('roomList', toPublicRooms(rooms));

      console.log(`[Room] 방 생성 완료 - ID: ${room.id}, 이름: ${room.name}`);
    } catch (error) {
      console.error('[createRoom Error]', error);
      socket.emit('createRoomError', error.message);
    }
  });

  /**
   * 방 목록 조회 이벤트
   */
  socket.on('roomList', async () => {
    if (!limiters.roomList.allow(socket.id)) return; // 연타는 조용히 무시 (방 목록은 바뀔 때 서버가 알아서 보낸다)
    try {
      const rooms = await roomService.getWaitingRooms();
      socket.emit('roomList', toPublicRooms(rooms));
      console.log(`[Room] 방 목록 조회 - ${rooms.length}개 방`);
    } catch (error) {
      console.error('[roomList Error]', error);
      socket.emit('roomListError', error.message);
    }
  });

  /**
   * 방 입장 이벤트
   */
  socket.on('joinRoom', async (roomId) => {
    if (typeof roomId !== 'string' || !limiters.roomAction.allow(socket.id)) {
      socket.emit('faildJoinRoom', '요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.');
      return;
    }
    try {
      console.log(`[Room] 방 입장 요청 - 방 ID: ${roomId}`);

      await withRoomLock(userLockKey(socket), () => withRoomLock(roomId, async () => {
        const room = await roomService.joinRoom(socket.id, roomId);
        socket.leave('lobby');  // 방 입장 → 로비 룸 탈퇴
        socket.join(roomId);
        clearGameCountdown(io, roomId, 'user-joined');
        socket.emit('successJoinRoom', toPublicRoom(room));
        socket.to(roomId).emit('joinUser', {
          users: toPublicUsers(room.users),
          maxUserCnt: room.maxUserCnt
        });

        const rooms = await roomService.getWaitingRooms();
        io.to('lobby').emit('roomList', toPublicRooms(rooms));

        const userName = await userService.getUserName(socket.id);
        console.log(`[Room] 방 입장 완료 - 방: ${room.name}, 사용자: ${userName}`);
      }));
    } catch (error) {
      console.error('[joinRoom Error]', error);
      socket.emit('faildJoinRoom', error.message);
    }
  });

  /**
   * 방 나가기 이벤트
   */
  socket.on('leaveRoom', async (roomId) => {
    if (typeof roomId !== 'string' || !limiters.roomAction.allow(socket.id)) {
      socket.emit('leaveRoomResult', { status: 429, message: '요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.' });
      return;
    }
    try {
      console.log(`[Room] 방 나가기 요청 - 방 ID: ${roomId}`);

      await withRoomLock(roomId, async () => {
        const result = await roomService.leaveRoom(socket.id, roomId);
        socket.leave(roomId);
        socket.join('lobby');  // 방 퇴장 → 로비 룸 재입장
        clearGameCountdown(io, roomId, 'user-left');
        socket.emit('leaveRoomResult', {
          status: 200,
          message: 'successLeaveRoom'
        });

        if (!result.roomRemoved) {
          socket.to(roomId).emit('leaveUser', {
            users: toPublicUsers(result.updatedUsers),
            newManager: toPublicUser(result.newManager)
          });
          // 게임 중이었다면 남은 사람들의 화면(차례/플레이어 목록)을 맞추거나 게임을 종료한다
          await syncGameAfterLeave(io, roomId);
        }

        const rooms = await roomService.getWaitingRooms();
        io.to('lobby').emit('roomList', toPublicRooms(rooms));

        console.log(`[Room] 방 나가기 완료 - 방 ID: ${roomId}, 방 삭제: ${result.roomRemoved}`);
      });
    } catch (error) {
      console.error('[leaveRoom Error]', error);
      socket.emit('leaveRoomResult', {
        status: 400,
        message: error.message
      });
    }
  });

  /**
   * 방장이 대기실에서 다른 플레이어를 내보낸다 (주로 연결이 끊겨 돌아오지 않는 사람).
   * 게임 중에는 내보낼 수 없다 — 게임 중 끊긴 사람은 서버가 대신 카드를 내며 진행한다.
   */
  socket.on('kickPlayer', async (targetId) => {
    if (typeof targetId !== 'string' || !limiters.roomAction.allow(socket.id)) {
      socket.emit('kickError', '요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.');
      return;
    }
    try {
      const roomId = await userService.getUserRoom(socket.id);
      if (!roomId) {
        socket.emit('kickError', '참여 중인 방이 없습니다.');
        return;
      }
      await withRoomLock(roomId, async () => {
        const room = await roomService.getRoomById(roomId);
        const me = room?.users.find(u => u.id === socket.id);
        if (!me) {
          socket.emit('kickError', '참여 중인 방이 없습니다.');
          return;
        }
        if (!me.manager) {
          socket.emit('kickError', '방장만 내보낼 수 있습니다.');
          return;
        }
        if (room.status !== 'waiting') {
          socket.emit('kickError', '게임 중에는 내보낼 수 없습니다.');
          return;
        }
        if (targetId === socket.id) {
          socket.emit('kickError', '자기 자신은 내보낼 수 없습니다.');
          return;
        }
        const target = room.users.find(u => u.id === targetId);
        if (!target) {
          socket.emit('kickError', '이미 방에 없는 플레이어입니다.');
          return;
        }

        // 끊긴 채 기다리던 사람이면 유예 정리를 멈추고 여기서 처리한다
        disconnectGrace.cancel(targetId);
        const result = await roomService.leaveRoom(targetId, roomId);
        clearGameCountdown(io, roomId, 'user-kicked');

        const targetSocket = io.sockets?.sockets?.get(targetId);
        if (targetSocket?.connected) {
          targetSocket.leave(roomId);
          targetSocket.join('lobby');
          targetSocket.emit('kicked', { roomId, message: '방장이 방에서 내보냈습니다.' });
        } else {
          // 연결이 없는 사람: 돌아와도 새로 접속한 것처럼 로비에서 시작하도록 유저 정보도 지운다
          await userService.disconnectUser(targetId);
        }

        io.to(roomId).emit('leaveUser', {
          users: toPublicUsers(result.updatedUsers),
          newManager: toPublicUser(result.newManager),
          kicked: { id: targetId, name: target.name },
        });

        const rooms = await roomService.getWaitingRooms();
        io.to('lobby').emit('roomList', toPublicRooms(rooms));
        console.log(`[Room] 내보내기 - 방 ID: ${roomId}, 대상: ${target.name}`);
      });
    } catch (error) {
      console.error('[kickPlayer Error]', error);
      socket.emit('kickError', error.message);
    }
  });
};
