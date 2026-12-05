/**
 * 연결이 잠깐 끊긴 플레이어를 바로 방에서 빼지 않고 잠시 기다려 주는 유예 처리.
 *
 * 휴대폰에서 초대 링크를 복사해 카카오톡 등 다른 앱으로 갔다 오면 브라우저가 멈추면서
 * 소켓이 끊긴다. 예전에는 끊기는 즉시 방에서 내보내고 유저 정보도 지워서, 돌아오면
 * 로비로 튕겼다. Socket.IO 연결 상태 복구(connectionStateRecovery)가 같은 소켓 ID로
 * 다시 붙여 주므로, 그동안 방 자리와 유저 정보를 지우지 않고 남겨 둔다.
 *
 * - 대기실/로비: 유예 시간(기본 2분) 뒤 정리한다. 그 사이 방장은 내보낼 수 있다.
 * - 게임 중: 정리 타이머 없이 '연결 끊김' 상태로 자리를 지키고, 차례가 오면 서버가 대신 카드를 낸다
 *   (gameEvents 의 자동 진행). 게임이 끝났는데도 돌아오지 않았으면 그때부터 대기실 유예를 적용한다.
 * - 직접 나가기(탭 닫기 포함 클라이언트가 명시적으로 끊은 경우)는 기다리지 않는다.
 *
 * 이 서버는 한 프로세스로 돈다는 전제(어댑터 없음)라 상태를 메모리에 둔다.
 */

function msFromEnv(name, fallback) {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

const WAITING_GRACE_MS = msFromEnv('DISCONNECT_GRACE_WAITING_MS', 2 * 60 * 1000);
// 소켓 복구 허용 시간: 게임 중에는 끝날 때까지 자리를 지키므로 대기실 유예보다 넉넉히 둔다 (server.js)
const RECOVERY_MS = Math.max(WAITING_GRACE_MS, msFromEnv('DISCONNECT_RECOVERY_MS', 10 * 60 * 1000));

// 클라이언트가 의도적으로 연결을 끊은 경우 — 다시 돌아오지 않으므로 바로 정리
const INTENTIONAL_REASONS = new Set(['client namespace disconnect', 'server namespace disconnect']);

const pending = new Map(); // socketId -> 정리 타이머
const offline = new Set(); // 연결이 끊긴 채 자리를 지키고 있는 socketId

/** 끊긴 이유로 유예 시간을 정한다. 0 이면 바로 정리 */
function graceFor(reason) {
  return INTENTIONAL_REASONS.has(reason) ? 0 : WAITING_GRACE_MS;
}

function clearTimer(socketId) {
  const timer = pending.get(socketId);
  if (!timer) return false;
  clearTimeout(timer);
  pending.delete(socketId);
  return true;
}

/** 정리 없이 '연결 끊김' 상태로만 둔다 (게임 중) */
function markOffline(socketId) {
  clearTimer(socketId);
  offline.add(socketId);
}

/** 유예 후 cleanup 을 실행하도록 예약한다. 이미 예약돼 있으면 새로 건다. */
function schedule(socketId, delayMs, cleanup) {
  clearTimer(socketId);
  const run = () => {
    pending.delete(socketId);
    offline.delete(socketId);
    return cleanup();
  };
  if (!(delayMs > 0)) {
    return Promise.resolve().then(run);
  }
  offline.add(socketId);
  const timer = setTimeout(() => {
    Promise.resolve().then(run).catch(err => console.error('[disconnectGrace cleanup Error]', err));
  }, delayMs);
  if (timer.unref) timer.unref();
  pending.set(socketId, timer);
  return Promise.resolve();
}

/** 같은 소켓 ID 로 다시 연결됐거나 방에서 빠졌으면 끊김 상태와 예약된 정리를 지운다. 끊김 상태였으면 true */
function cancel(socketId) {
  const hadTimer = clearTimer(socketId);
  const wasOffline = offline.delete(socketId);
  return hadTimer || wasOffline;
}

/** 연결이 끊긴 채 자리를 지키는 중인가 (정리 대기 중 포함) */
function isOffline(socketId) {
  return offline.has(socketId);
}

/** 정리 타이머가 걸려 있는가 */
function isPending(socketId) {
  return pending.has(socketId);
}

module.exports = {
  WAITING_GRACE_MS,
  RECOVERY_MS,
  graceFor,
  markOffline,
  schedule,
  cancel,
  isOffline,
  isPending,
};
