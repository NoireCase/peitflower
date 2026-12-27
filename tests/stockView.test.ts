import { describe, expect, it } from 'vitest';
import {
  STOCK_VIEW_STORAGE_KEY,
  loadStockView,
  parseStockView,
  saveStockView,
  type StockViewPrefs,
} from '../src/stockView';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

describe('背包筛选开关持久化', () => {
  it('读取保存的持有与种子勾选', () => {
    const storage = memoryStorage({
      [STOCK_VIEW_STORAGE_KEY]: JSON.stringify({ onlyOwned: true, showSeeds: true }),
    });
    expect(loadStockView(storage)).toEqual({ onlyOwned: true, showSeeds: true });
  });

  it('写入后再次读取保持勾选（模拟切到别的页面再回来）', () => {
    const storage = memoryStorage();
    const prefs: StockViewPrefs = { onlyOwned: true, showSeeds: false };
    saveStockView(storage, prefs);
    expect(loadStockView(storage)).toEqual(prefs);
    expect(JSON.parse(storage.data.get(STOCK_VIEW_STORAGE_KEY) ?? '{}')).toEqual(prefs);
  });

  it('损坏、非对象或非布尔值回退为未勾选', () => {
    expect(parseStockView(null)).toEqual({ onlyOwned: false, showSeeds: false });
    expect(parseStockView('{bad')).toEqual({ onlyOwned: false, showSeeds: false });
    expect(parseStockView('[]')).toEqual({ onlyOwned: false, showSeeds: false });
    expect(parseStockView(JSON.stringify({ onlyOwned: 'true', showSeeds: 1 }))).toEqual({
      onlyOwned: false,
      showSeeds: false,
    });
    expect(parseStockView(JSON.stringify({ onlyOwned: true, showSeeds: 'x' }))).toEqual({
      onlyOwned: true,
      showSeeds: false,
    });
  });

  it('没有存储或存储抛错时不崩溃', () => {
    expect(loadStockView(null)).toEqual({ onlyOwned: false, showSeeds: false });
    const brokenRead = { getItem(): string | null { throw new Error('denied'); } };
    expect(loadStockView(brokenRead)).toEqual({ onlyOwned: false, showSeeds: false });
    const brokenWrite = { setItem(): void { throw new Error('denied'); } };
    expect(() => saveStockView(brokenWrite, { onlyOwned: true, showSeeds: true })).not.toThrow();
  });
});
