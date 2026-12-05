/**
 * 사용자 관련 Socket.IO 이벤트 핸들러
 */
const userService = require('../services/userServices');
const roomService = require('../services/roomService');
const { clearGameCountdown } = require('../utils/gameCountdown');
const { limiters } = require('../utils/socketRateLimiter');
const { generateNickname, sanitizeNickname } = require('../utils/nickname');
const { withRoomLock } = require('../utils/roomLock');
const { syncGameAfterLeave } = require('./leaveSync');
const disconnectGrace = require('./disconnectGrace');
const { toPublicRoom, toPublicRooms, toPublicUser, toPublicUsers } = require('../utils/publicView');

/**
 * 사용자 관련 이벤트 핸들러 등록
 * @param {Socket} socket - Socket.IO Socket Instance
 * @param {Server} io - Socket.IO Server Instance
 */
module.exports = function(socket, io) {
  // OAuth 로그인 사용자의 경우 세션에서 displayName을 가져와 기본 닉네임으로 사용
  const sessionUser = socket.request?.user;
  const defaultName = sessionUser?.displayName
    ? sessionUser.displayName
    : generateNickname();

  // 잠깐 끊겼다가 같은 소켓 ID 로 복구된 연결: 방·유저 정보가 그대로 살아 있으면 이어서 플레이
  if (socket.recovered) {
    disconnectGrace.cancel(socket.id);
    (async () => {
      try {
        const name = await userService.getUserName(socket.id);
        if (!name) {
          // 유예 시간이 지나 이미 정리된 경우: 새로 접속한 것처럼 초기화 (클라이언트는 로비로 이동)
          // 복구된 소켓은 예전 방 채널에도 들어가 있으므로 빼 준다
          for (const r of [...socket.rooms]) {
            if (r !== socket.id) socket.leave(r);
          }
          await initNewConnection();
          return;
        }
        const roomId = await userService.getUserRoom(socket.id);
        if (roomId) {
          socket.to(roomId).emit('playerConnection', { id: socket.id, connected: true });
        }
        socket.emit('sessionResumed', { roomId: roomId || null });
        console.log(`[Socket] 연결 복구: ${socket.id} (방: ${roomId || '없음'})`);
      } catch (error) {
        console.error('[connection recover Error]', error);
      }
    })();
  } else {
    initNewConnection();
  }

  function initNewConnection() {
    // 로비에 있는 클라이언트만 방 목록 업데이트를 받도록 로비 룸에 참가
    socket.join('lobby');
    return (async () => {
      try {
        await userService.connectUser(socket.id, defaultName);
        const waitingRooms = await roomService.getWaitingRooms();
        socket.emit('connecting', {
          nickname: defaultName,
          roomList: toPublicRooms(waitingRooms),
          // 로그인 사용자면 계정 정보도 함께 전달
          account: sessionUser
            ? {
                id: sessionUser.id,
                provider: sessionUser.provider,
                displayName: sessionUser.displayName,
                avatar: sessionUser.avatar || '',
              }
            : null,
        });
      } catch (error) {
        console.error('[connection init Error]', error);
        socket.emit('connecting', {
          nickname: defaultName,
          roomList: [],
          account: null,
          error: '서버 오류가 발생했습니다.'
        });
      }
    })();
  }
  console.log(`[Socket] 새로운 클라이언트 연결: ${socket.id} (계정: ${sessionUser?.id || '게스트'})`);

  /**
   * 닉네임 변경 이벤트
   */
  socket.on('change name', async (newName) => {
    if (!limiters.changeName.allow(socket.id)) {
      socket.emit('name change error', '요청이 너무 빠릅니다. 잠시 후 다시 시도하세요.');
      return;
    }
    try {
      const cleanName = sanitizeNickname(newName);
      if (!cleanName) {
        socket.emit('name change error', '닉네임을 입력해주세요.');
        return;
      }
      // 방 플레이어 목록에는 입장할 때의 이름이 저장되므로, 방 안에서 바꾸면 화면마다 이름이 달라진다
      if (await userService.getUserRoom(socket.id)) {
        socket.emit('name change error', '방에서는 닉네임을 바꿀 수 없습니다.');
        return;
      }

      await userService.updateUserName(socket.id, cleanName);
      socket.emit('name change successful', cleanName);
      console.log(`[User] ${socket.id} 닉네임 변경: ${cleanName}`);
    } catch (error) {
      console.error('[change name Error]', error);
      socket.emit('name change error', error.message);
    }
  });

  /**
   * 연결 해제 이벤트
   */
  socket.on('disconnect', async (reason) => {
    const { cleanupSocket } = require('../utils/socketRateLimiter');
    cleanupSocket(socket.id);
    const socketId = socket.id;
    try {
      console.log(`[Socket] 클라이언트 연결 해제: ${socketId} (${reason})`);

      const roomId = await userService.getUserRoom(socketId);
      let roomStatus = null;
      if (roomId) {
        const room = await roomService.getRoomById(roomId);
        roomStatus = room?.status || null;
        // 끊긴 사람을 기다리는 동안 게임이 시작되지 않도록 카운트다운은 바로 취소
        clearGameCountdown(io, roomId, 'user-disconnected');
      }

      const delay = disconnectGrace.graceFor(reason, roomStatus);
      if (delay > 0 && roomId) {
        // 같은 방 사람들에게 '연결 끊김' 표시
        io.to(roomId).emit('playerConnection', { id: socketId, connected: false });
      }
      await disconnectGrace.schedule(socketId, delay, () => cleanupDisconnectedUser(io, socketId));
    } catch (error) {
      console.error('[disconnect Error]', error);
    }
  });
};

/**
 * 끊긴 유저를 방에서 내보내고 유저 정보를 지운다 (유예 시간이 지났거나 직접 나간 경우).
 * 소켓 객체는 이미 사라졌을 수 있으므로 socket 대신 io 로 보낸다.
 */
async function cleanupDisconnectedUser(io, socketId) {
  try {
    // 여러 명이 동시에 끊겨도 방 상태(JSON 통째 읽고-쓰기)가 서로 덮어쓰이지 않도록 방 단위로 직렬화
    const roomId = await userService.getUserRoom(socketId);
    if (roomId) {
      await withRoomLock(roomId, async () => {
        const currentRoom = await roomService.getRoomByUser(socketId);
        if (!currentRoom) return;
        const result = await roomService.leaveRoom(socketId, currentRoom.id);
        clearGameCountdown(io, currentRoom.id, 'user-disconnected');

        if (!result.roomRemoved) {
          io.to(currentRoom.id).emit('leaveUser', {
            users: toPublicUsers(result.updatedUsers),
            newManager: toPublicUser(result.newManager)
          });
          // 게임 중 연결이 끊긴 경우에도 남은 사람들의 차례/플레이어 목록을 맞추거나 게임을 종료한다
          await syncGameAfterLeave(io, currentRoom.id);
        }

        const rooms = await roomService.getWaitingRooms();
        io.to('lobby').emit('roomList', toPublicRooms(rooms));
      });
    }

    await userService.disconnectUser(socketId);

    console.log(`[Socket] 연결 해제 처리 완료: ${socketId}`);
  } catch (error) {
    console.error('[disconnect cleanup Error]', error);
  }
}

module.exports.cleanupDisconnectedUser = cleanupDisconnectedUser;
