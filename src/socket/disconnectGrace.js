/**
 * 연결이 잠깐 끊긴 플레이어를 바로 방에서 빼지 않고 잠시 기다려 주는 유예 처리.
 *
 * 휴대폰에서 초대 링크를 복사해 카카오톡 등 다른 앱으로 갔다 오면 브라우저가 멈추면서
 * 소켓이 끊긴다. 예전에는 끊기는 즉시 방에서 내보내고 유저 정보도 지워서, 돌아오면
 * 로비로 튕겼다. Socket.IO 연결 상태 복구(connectionStateRecovery)가 같은 소켓 ID로
 * 다시 붙여 주므로, 그동안 방 자리와 유저 정보를 지우지 않고 남겨 둔다.
 *
 * - 대기실: 친구를 부르러 앱을 오가는 경우가 많아 넉넉히 기다린다.
 * - 게임 중: 끊긴 사람 차례에서 게임이 멈추므로 짧게 기다린다.
 * - 직접 나가기(탭 닫기 포함 클라이언트가 명시적으로 끊은 경우)는 기다리지 않는다.
 */

function msFromEnv(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

const WAITING_GRACE_MS = msFromEnv('DISCONNECT_GRACE_WAITING_MS', 2 * 60 * 1000);
const PLAYING_GRACE_MS = msFromEnv('DISCONNECT_GRACE_PLAYING_MS', 30 * 1000);
// 소켓 복구 허용 시간은 가장 긴 유예와 같아야 한다 (server.js 의 connectionStateRecovery)
const MAX_GRACE_MS = Math.max(WAITING_GRACE_MS, PLAYING_GRACE_MS);

// 클라이언트가 의도적으로 연결을 끊은 경우 — 다시 돌아오지 않으므로 바로 정리
const INTENTIONAL_REASONS = new Set(['client namespace disconnect', 'server namespace disconnect']);

const pending = new Map(); // socketId -> timeout

function graceFor(reason, roomStatus) {
  if (INTENTIONAL_REASONS.has(reason)) return 0;
  return roomStatus === 'playing' ? PLAYING_GRACE_MS : WAITING_GRACE_MS;
}

/** 유예 후 cleanup 을 실행하도록 예약한다. 이미 예약돼 있으면 새로 건다. */
function schedule(socketId, delayMs, cleanup) {
  cancel(socketId);
  if (!(delayMs > 0)) {
    return Promise.resolve().then(cleanup);
  }
  const timer = setTimeout(() => {
    pending.delete(socketId);
    Promise.resolve().then(cleanup).catch(err => console.error('[disconnectGrace cleanup Error]', err));
  }, delayMs);
  if (timer.unref) timer.unref();
  pending.set(socketId, timer);
  return Promise.resolve();
}

/** 같은 소켓 ID 로 다시 연결되면 예약된 정리를 취소한다. 취소했으면 true */
function cancel(socketId) {
  const timer = pending.get(socketId);
  if (!timer) return false;
  clearTimeout(timer);
  pending.delete(socketId);
  return true;
}

function isPending(socketId) {
  return pending.has(socketId);
}

module.exports = {
  WAITING_GRACE_MS,
  PLAYING_GRACE_MS,
  MAX_GRACE_MS,
  graceFor,
  schedule,
  cancel,
  isPending,
};
