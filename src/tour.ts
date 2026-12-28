/** 首次进入交互引导完成状态与重看标记（仅存 localStorage，不写入 Save）。 */

export const TOUR_STORAGE_KEY = 'peitflower-tour-v1-done';
export const TOUR_REPLAY_KEY = 'peitflower-tour-v1-replay';

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem' | 'removeItem'>;

export function isTourDone(storage: ReadableStorage | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(TOUR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function isTourReplayRequested(storage: ReadableStorage | null): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(TOUR_REPLAY_KEY) === '1';
  } catch {
    return false;
  }
}

export function clearTourReplay(storage: WritableStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(TOUR_REPLAY_KEY);
  } catch {
    // 忽略存储不可用场景
  }
}

export function markTourDone(storage: WritableStorage | null): void {
  if (!storage) return;
  try {
    storage.setItem(TOUR_STORAGE_KEY, '1');
    storage.removeItem(TOUR_REPLAY_KEY);
  } catch {
    // 忽略存储不可用场景
  }
}

export function resetTour(storage: WritableStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(TOUR_STORAGE_KEY);
    storage.setItem(TOUR_REPLAY_KEY, '1');
  } catch {
    // 忽略存储不可用场景
  }
}
