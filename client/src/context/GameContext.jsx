import React, { createContext, useContext, useReducer, useRef, useEffect, useCallback } from 'react';
import { io } from 'socket.io-client';
import { emitFx } from '../fx/fxBus.js';
import { startClockSync, setClockActive } from '../net/clock.js';

const GameContext = createContext(null);

const initialState = {
  screen: 'loading',       // 'loading' | 'lobby' | 'waiting' | 'game' | 'result'
  socketConnected: false,  // 소켓 connecting 이벤트 수신 여부
  nickname: '',
  mySocketId: null,
  roomId: null,
  roomName: '',
  users: [],
  maxUserCnt: 4,
  isPrivate: false,
  roomList: [],
  isMyTurn: false,
  handCount: 0,            // 내 덱 장수 (서버는 내용 없이 장수만 보낸다)
  playerStacks: {},        // { [playerId]: { cards: [], name: '' } }
  gameStatePlayers: [],    // gameState에서 온 { id, name, cardCount }[]
  currentTurn: 0,
  discardedCount: 0,       // 버림 더미 장수 (뒤집어 놓은 카드라 내용은 모른다)
  countdown: null,         // null | number | 'GO!'
  countdownSub: '',
  halliGalliResult: null,  // 최근 벨 결과
  bellOrder: null,         // { round, presses: [{ rank, playerId, name, delta }] } 서버가 받은 벨 누른 순서
  fxSeq: 0,                // 바닥에 놓인 카드마다 붙이는 고유 번호 (새로 놓인 카드만 애니메이션하기 위함)
  gameResult: null,        // { winner, finalScores }
  connectError: false,
  offlineIds: {},          // { [playerId]: true } 연결이 끊겨 돌아오길 기다리는 플레이어
  chat: [],                // [{ userId, name, text, ts }] 같은 방의 채팅 (최근 100건)
  chatUnread: 0,
  chatOpen: false,         // 게임 화면의 채팅 시트가 열려 있는지
  notification: null,      // { message, type } 일시 알림
};

function reducer(state, action) {
  switch (action.type) {

    case 'SOCKET_READY':
      // 소켓 연결 완료 — 서버가 부여한 임시 닉네임으로 바로 로비 진입.
      // 방에 있다가 연결이 너무 오래 끊겨 새로 접속한 경우에도 이전 방 화면 상태는 비운다.
      return {
        ...state,
        ...(state.roomId ? reducer(state, { type: 'ROOM_LEFT' }) : null),
        screen: 'lobby',
        socketConnected: true,
        connectError: false,
        nickname: action.nickname,
        mySocketId: action.socketId,
        roomList: action.roomList || [],
      };

    case 'CONNECT_ERROR':
      return { ...state, connectError: true };

    case 'ROOM_LIST':
      return { ...state, roomList: action.rooms };

    case 'ROOM_JOINED':
      return {
        ...state,
        ...(state.roomId !== action.room.id ? { chat: [], chatUnread: 0, chatOpen: false } : null),
        screen: 'waiting',
        roomId: action.room.id,
        roomName: action.room.name,
        users: action.room.users || [],
        maxUserCnt: action.room.maxUserCnt || 4,
        isPrivate: !!action.room.private,
      };

    case 'ROOM_LEFT':
      return {
        ...state,
        chat: [],
        chatUnread: 0,
        chatOpen: false,
        screen: 'lobby',
        roomId: null,
        roomName: '',
        users: [],
        countdown: null,
        handCount: 0,
        playerStacks: {},
        gameStatePlayers: [],
        currentTurn: 0,
        discardedCount: 0,
        bellOrder: null,
        gameResult: null,
        offlineIds: {},
      };

    case 'USERS_UPDATED':
      return {
        ...state,
        users: action.users || [],
        maxUserCnt: action.maxUserCnt || state.maxUserCnt,
        offlineIds: Object.fromEntries((action.users || []).filter(u => u.offline && u.id !== state.mySocketId).map(u => [u.id, true])),
      };

    case 'PLAYER_CONNECTION': {
      // 복구 시 서버가 놓친 메시지를 다시 보내면서 '내가 끊겼다'는 알림도 함께 온다. 나 자신은 표시하지 않는다
      if (action.id === state.mySocketId) return state;
      const offlineIds = { ...state.offlineIds };
      if (action.connected) delete offlineIds[action.id];
      else offlineIds[action.id] = true;
      return { ...state, offlineIds };
    }

    case 'NICKNAME_CHANGED':
      return { ...state, nickname: action.nickname };

    case 'COUNTDOWN_START':
      return {
        ...state,
        countdown: action.total,
        countdownSub: '모든 플레이어가 준비되었습니다!',
      };

    case 'COUNTDOWN_TICK':
      return {
        ...state,
        countdown: action.secondsLeft,
        countdownSub: '게임이 곧 시작됩니다!',
      };

    case 'COUNTDOWN_CANCEL':
      return { ...state, countdown: null, countdownSub: '' };

    case 'GAME_START': {
      const stacks = {};
      if (action.players) {
        action.players.forEach(p => {
          stacks[p.id] = { cards: [], name: p.name };
        });
      }
      return {
        ...state,
        screen: 'game',
        countdown: 'GO!',
        countdownSub: '',
        gameStatePlayers: action.players || [],
        playerStacks: stacks,
        discardedCount: 0,
        bellOrder: null,
        gameResult: null,
      };
    }

    case 'HIDE_COUNTDOWN':
      return { ...state, countdown: null };

    case 'YOUR_HAND':
      return { ...state, handCount: Number.isInteger(action.count) ? action.count : 0 };

    case 'CARD_PLAYED': {
      // action.playerId, action.result.playedCard
      if (!action.playerId || !action.result || !action.result.playedCard) return state;
      const fxSeq = (state.fxSeq || 0) + 1;
      const card = { ...action.result.playedCard, _k: fxSeq };
      const prevStack = state.playerStacks[action.playerId] || { cards: [], name: action.playerName || '' };
      const newCards = [...prevStack.cards, card].slice(-3); // 최대 3장 표시
      const nextTurn = action.result.nextTurn;
      const players = state.gameStatePlayers.map(p =>
        p.id === action.playerId && action.result.playerCardCount !== undefined
          ? { ...p, cardCount: action.result.playerCardCount }
          : p
      );
      const hasNextTurn = typeof nextTurn === 'number';
      return {
        ...state,
        fxSeq,
        gameStatePlayers: players,
        currentTurn: hasNextTurn ? nextTurn : state.currentTurn,
        isMyTurn: hasNextTurn ? players[nextTurn]?.id === state.mySocketId : state.isMyTurn,
        playerStacks: {
          ...state.playerStacks,
          [action.playerId]: { ...prevStack, cards: newCards },
        },
      };
    }

    case 'GAME_STATE': {
      // { players: [{id, name, cardCount}], currentTurn, discardedCount }
      const newIsMyTurn = action.players
        ? action.currentTurn < action.players.length &&
          action.players[action.currentTurn]?.id === state.mySocketId
        : state.isMyTurn;
      return {
        ...state,
        gameStatePlayers: action.players || state.gameStatePlayers,
        currentTurn: action.currentTurn ?? state.currentTurn,
        discardedCount: action.discardedCount ?? state.discardedCount,
        isMyTurn: newIsMyTurn,
      };
    }

    case 'HALLI_RESULT': {
      // 성공 시 중앙 카드 더미 초기화
      const newStacks = action.success
        ? Object.fromEntries(
            Object.entries(state.playerStacks).map(([id, s]) => [id, { ...s, cards: [] }])
          )
        : state.playerStacks;
      return {
        ...state,
        halliGalliResult: action,
        playerStacks: newStacks,
        discardedCount: action.success ? 0 : (action.discardedCount ?? state.discardedCount),
      };
    }

    case 'CLEAR_HALLI_RESULT':
      return { ...state, halliGalliResult: null };

    case 'BELL_ORDER':
      return { ...state, bellOrder: { round: action.round, presses: action.presses || [] } };

    case 'CLEAR_BELL_ORDER':
      // 그 사이 새 라운드가 시작됐으면 지우지 않는다
      return state.bellOrder && state.bellOrder.round === action.round ? { ...state, bellOrder: null } : state;

    case 'GAME_END':
      return {
        ...state,
        screen: 'result',
        gameResult: { winner: action.winner, finalScores: action.finalScores },
        countdown: null,
        isMyTurn: false,
        bellOrder: null,
        handCount: 0,
        // 서버가 종료 시 모든 유저를 waiting 으로 되돌리므로 동기화
        users: state.users.map(u => ({ ...u, readyStatus: 'waiting' })),
      };

    case 'CHAT_MESSAGE': {
      const msg = { userId: action.userId, name: action.name, text: action.text, ts: action.ts };
      const mine = msg.userId === state.mySocketId;
      return {
        ...state,
        chat: [...state.chat, msg].slice(-100),
        chatUnread: state.chatOpen || mine ? state.chatUnread : state.chatUnread + 1,
      };
    }

    case 'CHAT_OPEN':
      return { ...state, chatOpen: true, chatUnread: 0 };

    case 'CHAT_CLOSE':
      return { ...state, chatOpen: false };

    case 'SHOW_NOTIFICATION':
      return { ...state, notification: { message: action.message, type: action.notifType } };

    case 'CLEAR_NOTIFICATION':
      return { ...state, notification: null };

    default:
      return state;
  }
}

export function GameProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const socketRef = useRef(null);
  // 소켓 핸들러(처음 한 번 등록)에서 최신 상태를 읽기 위한 ref
  const stateRef = useRef(state);
  stateRef.current = state;
  // 지금 보고 있는 바닥 번호 (벨 시간 보정: 어떤 바닥을 보고 눌렀는지 서버에 알린다)
  const boardSeqRef = useRef(0);

  useEffect(() => {
    // env.js가 로드되면 __TOUCHDOWN_SOCKET_URL__ 사용, 아니면 현재 origin(개발: proxy 경유)
    const url = window.__TOUCHDOWN_SOCKET_URL__ || '';
    // 벨 결과 알림 타이머: 결과가 연달아 오면 이전 타이머가 새 알림을 일찍 지우지 않도록 하나만 유지
    let halliResultTimer = null;
    let bellOrderTimer = null;

    const socket = io(url, {
      reconnectionAttempts: 10,
      reconnectionDelayMax: 5000,
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;
    const stopClockSync = startClockSync(socket);

    let wasDisconnected = false;
    socket.on('connect', () => {
      // socket.id는 connect 이후 사용 가능
      // 잠깐 끊겼다가 같은 연결로 복구됨 (방·게임 그대로 이어서 진행, 놓친 메시지는 서버가 다시 보내 준다)
      if (wasDisconnected && socket.recovered) {
        dispatch({ type: 'SHOW_NOTIFICATION', message: '다시 연결되었습니다.', notifType: 'success' });
      }
      wasDisconnected = false;
    });

    socket.on('playerConnection', ({ id, connected }) => {
      dispatch({ type: 'PLAYER_CONNECTION', id, connected });
    });

    // 휴대폰에서 다른 앱(카톡 등)으로 갔다 오면 그동안 재연결 시도가 멈추거나 다 소진될 수 있다.
    // 화면으로 돌아오거나 네트워크가 다시 잡히면 바로 재연결한다 (끊긴 지 2분 안이면 방도 그대로 복구).
    const reconnectNow = () => {
      if (document.visibilityState === 'visible' && !socket.connected) socket.connect();
    };
    document.addEventListener('visibilitychange', reconnectNow);
    window.addEventListener('online', reconnectNow);
    window.addEventListener('pageshow', reconnectNow);
    // 탭을 닫거나 다른 사이트로 이동할 때는 바로 나가기 처리 (방 자리를 붙잡아 두지 않음)
    const onPageHide = (e) => {
      if (!e.persisted) socket.disconnect();
    };
    window.addEventListener('pagehide', onPageHide);

    socket.on('connecting', ({ nickname, roomList }) => {
      if (stateRef.current.roomId) {
        dispatch({ type: 'SHOW_NOTIFICATION', message: '연결이 오래 끊겨 방에서 나왔습니다.', notifType: 'warning' });
      }
      dispatch({
        type: 'SOCKET_READY',
        nickname,
        socketId: socket.id,
        roomList: roomList || [],
      });
      // 초대 링크(?room=방ID)로 들어왔으면 그 방에 바로 입장. 새로고침 때 다시 입장하지 않도록 주소에서 지운다
      const invited = new URLSearchParams(window.location.search).get('room');
      if (invited) {
        window.history.replaceState(null, '', window.location.pathname);
        socket.emit('joinRoom', invited);
      }
    });

    socket.on('connect_error', () => {
      dispatch({ type: 'CONNECT_ERROR' });
    });

    socket.on('roomList', (rooms) => {
      dispatch({ type: 'ROOM_LIST', rooms });
    });

    socket.on('roomCreated', (room) => {
      dispatch({ type: 'ROOM_JOINED', room });
    });

    socket.on('successJoinRoom', (room) => {
      dispatch({ type: 'ROOM_JOINED', room });
    });

    socket.on('joinUser', (payload) => {
      const users = Array.isArray(payload) ? payload : (payload?.users || []);
      const maxUserCnt = Array.isArray(payload) ? undefined : payload?.maxUserCnt;
      dispatch({ type: 'USERS_UPDATED', users, maxUserCnt });
    });

    socket.on('leaveUser', (payload) => {
      const users = Array.isArray(payload) ? payload : (payload?.users || []);
      dispatch({ type: 'USERS_UPDATED', users });
      if (payload?.kicked?.name) {
        dispatch({ type: 'SHOW_NOTIFICATION', message: `${payload.kicked.name}님이 방에서 나갔습니다.`, notifType: 'info' });
      }
    });

    // 방장이 대기실에서 나를 내보냄 → 로비로
    socket.on('kicked', (data) => {
      dispatch({ type: 'ROOM_LEFT' });
      dispatch({ type: 'SHOW_NOTIFICATION', message: data?.message || '방장이 방에서 내보냈습니다.', notifType: 'warning' });
    });

    socket.on('leaveRoomResult', ({ status }) => {
      if (status === 200) dispatch({ type: 'ROOM_LEFT' });
    });

    socket.on('updateReadyStatus', (users) => {
      if (Array.isArray(users)) dispatch({ type: 'USERS_UPDATED', users });
    });

    socket.on('name change successful', (name) => {
      dispatch({ type: 'NICKNAME_CHANGED', nickname: name });
    });

    socket.on('gameCountdownStart', ({ total }) => {
      dispatch({ type: 'COUNTDOWN_START', total });
    });

    socket.on('gameCountdown', ({ secondsLeft }) => {
      emitFx('countdown', { secondsLeft });
      dispatch({ type: 'COUNTDOWN_TICK', secondsLeft });
    });

    socket.on('gameCountdownCanceled', ({ reason }) => {
      dispatch({ type: 'COUNTDOWN_CANCEL' });
      if (reason !== 'completed') {
        dispatch({ type: 'SHOW_NOTIFICATION', message: '게임 시작이 취소되었습니다.', notifType: 'warning' });
      }
    });

    socket.on('gameStart', ({ message, gameData }) => {
      boardSeqRef.current = gameData?.boardSeq ?? 0;
      emitFx('gameStart', gameData);
      const players = gameData?.players || [];
      dispatch({ type: 'GAME_START', players });
      setTimeout(() => dispatch({ type: 'HIDE_COUNTDOWN' }), 900);
      if (message) {
        dispatch({ type: 'SHOW_NOTIFICATION', message, notifType: 'success' });
      }
    });

    socket.on('yourHand', (data) => {
      dispatch({ type: 'YOUR_HAND', count: data?.count });
    });

    socket.on('cardPlayed', (data) => {
      if (Number.isInteger(data?.result?.boardSeq)) boardSeqRef.current = data.result.boardSeq;
      emitFx('cardPlayed', data);
      dispatch({ type: 'CARD_PLAYED', ...data });
    });

    socket.on('gameState', (gs) => {
      if (Number.isInteger(gs?.boardSeq)) boardSeqRef.current = gs.boardSeq;
      dispatch({ type: 'GAME_STATE', ...gs });
    });

    socket.on('halliGalliResult', (data) => {
      if (Number.isInteger(data?.boardSeq)) boardSeqRef.current = data.boardSeq;
      // 성공 시 reducer 가 바닥 카드를 비우므로, 그 전에 이펙트가 카드 위치를 측정할 수 있게 먼저 알린다
      emitFx('halliResult', data);
      dispatch({ type: 'HALLI_RESULT', ...data });
      clearTimeout(halliResultTimer);
      halliResultTimer = setTimeout(() => dispatch({ type: 'CLEAR_HALLI_RESULT' }), 3000);
    });

    // 벨 누른 순서 (서버 도착 순). 마지막 갱신 후 2.5초 동안 보여준다
    socket.on('bellOrder', (data) => {
      if (!data || !Array.isArray(data.presses)) return;
      emitFx('bellOrder', data);
      dispatch({ type: 'BELL_ORDER', ...data });
      clearTimeout(bellOrderTimer);
      bellOrderTimer = setTimeout(() => dispatch({ type: 'CLEAR_BELL_ORDER', round: data.round }), 2500);
    });

    // 벨 거부(쿨타임·늦음·탈락)는 알림 대신 내 더미 위 글자로 보여준다
    socket.on('halliGalliError', (message) => {
      emitFx('bellError', { message: typeof message === 'string' ? message : '' });
    });

    socket.on('gameEnd', (data) => {
      emitFx('gameEnd', data);
      dispatch({ type: 'GAME_END', ...data });
    });

    socket.on('chat message', (msg) => {
      if (msg && typeof msg.text === 'string') {
        emitFx('chat', msg);
        dispatch({ type: 'CHAT_MESSAGE', ...msg });
      }
    });

    // 서버 에러 이벤트 → 사용자 알림
    const errorEvents = [
      'createRoomError', 'roomListError', 'faildJoinRoom', 'readyError',
      'playCardError', 'gameStateError', 'name change error', 'chatError', 'kickError',
    ];
    errorEvents.forEach(evt => {
      socket.on(evt, (message) => {
        dispatch({
          type: 'SHOW_NOTIFICATION',
          message: typeof message === 'string' ? message : '요청을 처리하지 못했습니다.',
          notifType: 'warning',
        });
      });
    });

    socket.on('disconnect', (reason) => {
      if (reason === 'io client disconnect') return;
      wasDisconnected = true;
      dispatch({ type: 'SHOW_NOTIFICATION', message: '서버와 연결이 끊어졌습니다. 재연결 중...', notifType: 'warning' });
    });

    // 업적/미션 알림
    socket.on('achievementsUnlocked', (achievements) => {
      achievements.forEach(a => {
        dispatch({ type: 'SHOW_NOTIFICATION', message: `업적 달성: ${a.title}`, notifType: 'success' });
      });
    });

    socket.on('missionsCompleted', (missions) => {
      missions.forEach(m => {
        dispatch({ type: 'SHOW_NOTIFICATION', message: `미션 완료: ${m.title}`, notifType: 'info' });
      });
    });

    return () => {
      document.removeEventListener('visibilitychange', reconnectNow);
      window.removeEventListener('online', reconnectNow);
      window.removeEventListener('pageshow', reconnectNow);
      window.removeEventListener('pagehide', onPageHide);
      clearTimeout(halliResultTimer);
      clearTimeout(bellOrderTimer);
      stopClockSync();
      socket.disconnect();
    };
  }, []);

  const emit = useCallback((event, ...args) => {
    socketRef.current?.emit(event, ...args);
  }, []);

  // 대기실·게임 화면에서만 핑/시계를 자주 잰다
  useEffect(() => {
    setClockActive(state.screen === 'waiting' || state.screen === 'game');
  }, [state.screen]);

  const getSocketId = useCallback(() => socketRef.current?.id || null, []);
  const getBoardSeq = useCallback(() => boardSeqRef.current, []);

  return (
    <GameContext.Provider value={{ state, dispatch, emit, getSocketId, getBoardSeq }}>
      {children}
    </GameContext.Provider>
  );
}

export function useGame() {
  const ctx = useContext(GameContext);
  if (!ctx) throw new Error('useGame must be used within GameProvider');
  return ctx;
}
