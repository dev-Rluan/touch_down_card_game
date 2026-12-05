const grace = require('../../socket/disconnectGrace');

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  grace.cancel('s1');
  jest.useRealTimers();
});

describe('graceFor', () => {
  test('직접 나간 경우는 기다리지 않는다', () => {
    expect(grace.graceFor('client namespace disconnect')).toBe(0);
    expect(grace.graceFor('server namespace disconnect')).toBe(0);
  });

  test('앱 전환 등으로 끊기면 대기실 유예만큼 기다린다', () => {
    expect(grace.graceFor('transport close')).toBe(grace.WAITING_GRACE_MS);
    expect(grace.graceFor('ping timeout')).toBe(grace.WAITING_GRACE_MS);
  });

  test('소켓 복구 허용 시간은 대기실 유예보다 짧지 않다', () => {
    expect(grace.RECOVERY_MS).toBeGreaterThanOrEqual(grace.WAITING_GRACE_MS);
  });
});

describe('markOffline', () => {
  test('게임 중 끊김: 정리 타이머 없이 끊김 상태만 둔다', () => {
    grace.markOffline('s1');
    expect(grace.isOffline('s1')).toBe(true);
    expect(grace.isPending('s1')).toBe(false);
    expect(grace.cancel('s1')).toBe(true);
    expect(grace.isOffline('s1')).toBe(false);
  });
});

describe('schedule / cancel', () => {
  test('유예 시간이 지나면 정리한다', async () => {
    const cleanup = jest.fn();
    await grace.schedule('s1', 1000, cleanup);
    expect(grace.isPending('s1')).toBe(true);

    jest.advanceTimersByTime(999);
    expect(cleanup).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(grace.isPending('s1')).toBe(false);
  });

  test('유예 중에 다시 연결되면 정리하지 않는다', async () => {
    const cleanup = jest.fn();
    await grace.schedule('s1', 1000, cleanup);
    expect(grace.isOffline('s1')).toBe(true);
    expect(grace.cancel('s1')).toBe(true);
    expect(grace.isOffline('s1')).toBe(false);

    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(cleanup).not.toHaveBeenCalled();
  });

  test('유예 0이면 바로 정리한다', async () => {
    const cleanup = jest.fn();
    await grace.schedule('s1', 0, cleanup);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(grace.isPending('s1')).toBe(false);
  });
});
