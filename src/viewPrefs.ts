export const VIEW_PREFS_STORAGE_KEY = 'peitflower-view-prefs-v1';

export type SavedView = 'actual' | 'plan' | 'diff';
export type SavedInspectorMode = 'flowers' | 'text' | 'heat';
export type SavedSideTab = 'adjust' | 'overview' | 'targets';

export type ViewPrefs = {
  focusedFieldId: string | null;
  view: SavedView;
  inspectorMode: SavedInspectorMode;
  sideTab: SavedSideTab;
  expandedSpecies: string[];
};

export const DEFAULT_VIEW_PREFS: ViewPrefs = {
  focusedFieldId: null,
  view: 'actual',
  inspectorMode: 'flowers',
  sideTab: 'overview',
  expandedSpecies: [],
};

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function isSavedView(value: unknown): value is SavedView {
  return value === 'actual' || value === 'plan' || value === 'diff';
}

function isSavedInspectorMode(value: unknown): value is SavedInspectorMode {
  return value === 'flowers' || value === 'text' || value === 'heat';
}

function isSavedSideTab(value: unknown): value is SavedSideTab {
  return value === 'adjust' || value === 'overview' || value === 'targets';
}

function sanitizeExpandedSpecies(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseViewPrefs(raw: string | null): ViewPrefs {
  if (!raw) {
    return { ...DEFAULT_VIEW_PREFS, expandedSpecies: [] };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_VIEW_PREFS, expandedSpecies: [] };
    }
    const obj = parsed as Record<string, unknown>;
    const focusedFieldId =
      typeof obj.focusedFieldId === 'string' && obj.focusedFieldId.trim() !== ''
        ? obj.focusedFieldId
        : null;
    return {
      focusedFieldId,
      view: isSavedView(obj.view) ? obj.view : DEFAULT_VIEW_PREFS.view,
      inspectorMode: isSavedInspectorMode(obj.inspectorMode)
        ? obj.inspectorMode
        : DEFAULT_VIEW_PREFS.inspectorMode,
      sideTab: isSavedSideTab(obj.sideTab) ? obj.sideTab : DEFAULT_VIEW_PREFS.sideTab,
      expandedSpecies: sanitizeExpandedSpecies(obj.expandedSpecies),
    };
  } catch {
    return { ...DEFAULT_VIEW_PREFS, expandedSpecies: [] };
  }
}

export function loadViewPrefs(storage: StorageLike | null | undefined): ViewPrefs {
  if (!storage) return { ...DEFAULT_VIEW_PREFS, expandedSpecies: [] };
  try {
    return parseViewPrefs(storage.getItem(VIEW_PREFS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_VIEW_PREFS, expandedSpecies: [] };
  }
}

export function saveViewPrefs(
  storage: StorageLike | null | undefined,
  prefs: ViewPrefs,
): void {
  if (!storage) return;
  try {
    const clean: ViewPrefs = {
      focusedFieldId:
        typeof prefs.focusedFieldId === 'string' && prefs.focusedFieldId.trim() !== ''
          ? prefs.focusedFieldId
          : null,
      view: isSavedView(prefs.view) ? prefs.view : DEFAULT_VIEW_PREFS.view,
      inspectorMode: isSavedInspectorMode(prefs.inspectorMode)
        ? prefs.inspectorMode
        : DEFAULT_VIEW_PREFS.inspectorMode,
      sideTab: isSavedSideTab(prefs.sideTab) ? prefs.sideTab : DEFAULT_VIEW_PREFS.sideTab,
      expandedSpecies: sanitizeExpandedSpecies(prefs.expandedSpecies),
    };
    storage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // 忽略受限存储或配额异常
  }
}

export function patchViewPrefs(
  storage: StorageLike | null | undefined,
  patch: Partial<ViewPrefs>,
): ViewPrefs {
  const current = loadViewPrefs(storage);
  const next: ViewPrefs = {
    focusedFieldId:
      patch.focusedFieldId === undefined
        ? current.focusedFieldId
        : patch.focusedFieldId,
    view: patch.view === undefined ? current.view : patch.view,
    inspectorMode:
      patch.inspectorMode === undefined ? current.inspectorMode : patch.inspectorMode,
    sideTab: patch.sideTab === undefined ? current.sideTab : patch.sideTab,
    expandedSpecies:
      patch.expandedSpecies === undefined
        ? current.expandedSpecies
        : sanitizeExpandedSpecies(patch.expandedSpecies),
  };
  saveViewPrefs(storage, next);
  return next;
}
