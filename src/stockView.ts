/** 背包筛选开关：切换主导航后仍保留。 */

export type StockViewPrefs = {
  onlyOwned: boolean;
  showSeeds: boolean;
};

export const STOCK_VIEW_STORAGE_KEY = 'peitflower-stock-view-v1';

const DEFAULT_VIEW: StockViewPrefs = { onlyOwned: false, showSeeds: false };

type ReadableStorage = Pick<Storage, 'getItem'>;
type WritableStorage = Pick<Storage, 'setItem'>;

/** 严格解析本地设置；损坏或旧数据回退到默认不勾选。 */
export function parseStockView(raw: string | null): StockViewPrefs {
  if (!raw) return { ...DEFAULT_VIEW };
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return { ...DEFAULT_VIEW };
    const record = value as Record<string, unknown>;
    return {
      onlyOwned: record.onlyOwned === true,
      showSeeds: record.showSeeds === true,
    };
  } catch {
    return { ...DEFAULT_VIEW };
  }
}

export function loadStockView(storage: ReadableStorage | null): StockViewPrefs {
  if (!storage) return { ...DEFAULT_VIEW };
  try {
    return parseStockView(storage.getItem(STOCK_VIEW_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_VIEW };
  }
}

export function saveStockView(storage: WritableStorage | null, value: StockViewPrefs): void {
  if (!storage) return;
  try {
    storage.setItem(
      STOCK_VIEW_STORAGE_KEY,
      JSON.stringify({ onlyOwned: value.onlyOwned === true, showSeeds: value.showSeeds === true }),
    );
  } catch {
    // 存储不可用时只影响下次打开是否记住筛选，不影响当前操作。
  }
}
