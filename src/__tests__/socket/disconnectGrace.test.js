const grace = require('../../socket/disconnectGrace');

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  grace.cancel('s1');
  jest.useRealTimers();
});

describe('graceFor', () => {
  test('직접 나간 경우는 기다리지 않는다', () => {
    expect(grace.graceFor('client namespace disconnect', 'waiting')).toBe(0);
    expect(grace.graceFor('server namespace disconnect', 'playing')).toBe(0);
  });

  test('앱 전환 등으로 끊기면 대기실은 길게, 게임 중은 짧게 기다린다', () => {
    expect(grace.graceFor('transport close', 'waiting')).toBe(grace.WAITING_GRACE_MS);
    expect(grace.graceFor('ping timeout', 'playing')).toBe(grace.PLAYING_GRACE_MS);
    expect(grace.PLAYING_GRACE_MS).toBeLessThan(grace.WAITING_GRACE_MS);
  });

  test('방에 없어도 유예한다 (로비에서 앱 전환 후 돌아와도 닉네임 유지)', () => {
    expect(grace.graceFor('transport close', null)).toBe(grace.WAITING_GRACE_MS);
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
    expect(grace.cancel('s1')).toBe(true);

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
