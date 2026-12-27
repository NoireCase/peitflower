"""Flower inventory-card recognition for Peitflower's desktop manual scan.

Adapted from MaaPetit's flower_vision.py
(https://github.com/architect9331/MaaPetit, AGPL-3.0-only, v0.3.0-beta.5)
for Peitflower (AGPL-3.0-only).
Only the inventory-recognition portion is kept here; game map/placement logic
is intentionally absent.

The recognizer expects a normalized 1280x720 BGR frame of the game's flower
inventory. It identifies each card's flower color and growth stage from the
bundled icon atlas, and reads the quantity with digit templates.
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import cv2
import numpy as np

DATA = Path(__file__).resolve().parent / "data"
Point = tuple[int, int]


@dataclass(frozen=True)
class Stack:
    name: str
    bud: bool
    count: int | None
    center: Point
    card_size: tuple[int, int] = (80, 80)


def _features(tiles):
    # Ignore the quantity overlay, emphasize chroma for near-identical bud silhouettes.
    f = tiles[:, 3:26, 4:28].astype(np.float32) - np.array([75, 83, 90], np.float32)
    f += 1.2 * (f - f.mean(axis=-1, keepdims=True))
    return f.reshape(len(f), -1)


def _mask(area, low, high):
    return cv2.inRange(area, np.array(low, np.uint8), np.array(high, np.uint8))


def _rects(mask):
    return sorted(tuple(cv2.boundingRect(c)) for c in
                  cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0])


class FlowerVision:
    def __init__(self, vertical_scale=1.0, horizontal_scale=1.0):
        self.sy = vertical_scale
        self.sx = horizontal_scale
        with np.load(DATA / "flower_ui.npz") as ui:
            self.ui = dict(ui)
        with np.load(DATA / "flower_inventory.npz") as atlas:
            self.names = atlas["names"].tolist()
            self.icons = _features(atlas["icons"])
            self.energy = np.square(self.icons).sum(axis=1)
        self.unidentified_cards = 0

    def page_progress(self, frame) -> tuple[int, int] | None:
        """Left and right edges of the read-only inventory progress indicator."""
        area = frame[692:715]
        mask = _mask(area, (110, 122, 125), (135, 148, 153))
        # At the right end the UID text can touch the bar. Keep long horizontal runs.
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((1, 35), np.uint8))
        bars = [(x, x + w) for x, _, w, h in _rects(mask) if w > 60 and 5 <= h <= 15]
        return max(bars, key=lambda bar: bar[1] - bar[0], default=None)

    def plausible_single_page(self, frame, stacks: list[Stack]) -> bool:
        # 单页应有可靠数量、从左端开始的连续卡片和可见的尾部空白。
        if not stacks or not any(s.count is not None for s in stacks):
            return False
        boxes = self.card_boxes(frame)
        if not boxes or boxes[0][0] > 45 or boxes[-1][0] + boxes[-1][2] > 1200:
            return False
        if any(not 80 <= b[0] - a[0] <= 95 for a, b in zip(boxes, boxes[1:])):
            return False
        # 更宽松的色域只用于否决疑似漏检的滚动条，不能推断进度。
        band = _mask(frame[692:715], (85, 96, 100), (162, 175, 183))
        runs = cv2.morphologyEx(band, cv2.MORPH_OPEN, np.ones((1, 45), np.uint8))
        return not any(w >= 55 and h >= 3 for _, _, w, h in _rects(runs))

    def _split_card_blob(self, mask, x: int, y: int, w: int, h: int) -> list[tuple[int, int, int, int]]:
        """Recover full cards from a blob merged with ground above the bottom dock."""
        min_w, max_w = 75 * self.sx, 83 * self.sx
        min_h, max_h = 76 * self.sy, 84 * self.sy
        expected_h = round(80 * self.sy)
        strip = round(28 * self.sy)
        dock_card_bot = round(720 - 30 * self.sy) - 594
        top_band = max(1, round(6 * self.sy))
        lower_top = y + h - strip
        recovered: list[tuple[int, int, int, int]] = []
        for cx, cy, cw, ch in _rects(mask[lower_top:y + h, x:x + w]):
            if not (min_w <= cw <= max_w and ch >= round(20 * self.sy)):
                continue
            card_x = x + cx
            card_bot = lower_top + cy + ch
            col = mask[y:card_bot, card_x:card_x + cw] > 0
            ys = np.flatnonzero(col.any(axis=1))
            if not len(ys):
                continue
            card_top = y + int(ys[0])
            card_h = card_bot - card_top
            if card_h > max_h:
                # Trim sparse ground pixels leaking above the card top edge.
                dense = np.flatnonzero(col.sum(axis=1) >= .45 * cw)
                if len(dense):
                    card_top = y + int(dense[0])
                    card_h = card_bot - card_top
            if card_h > max_h and w > max_w and abs(card_bot - dock_card_bot) <= 10 * self.sy:
                # Uniform ground matching card color fills above the dock;
                # anchor the card height from its clean dock-backed bottom edge.
                card_top = card_bot - expected_h
                card_h = expected_h
            if not (min_h <= card_h <= max_h) or card_top < 0:
                continue
            tile_mask = mask[card_top:card_bot, card_x:card_x + cw] > 0
            if tile_mask.mean() >= .35 and tile_mask[:top_band].sum(axis=1).max() >= .45 * cw:
                recovered.append((card_x, card_top + 594, cw, card_h))
        return recovered

    def card_boxes(self, frame, *, highlighted=False) -> list[tuple[int, int, int, int]]:
        """Full cards only, including flowers whose name or count is unreadable."""
        area = frame[594:]
        bounds = ((84, 95, 99), (105, 118, 129)) if highlighted else ((64, 73, 80), (86, 94, 102))
        mask = _mask(area, *bounds)
        # Card plates have a warm taupe tint (R > G > B); reject neutral/cool
        # sand or stone ground that falls inside the raw BGR box.
        b, g, r = area.astype(np.int16).transpose(2, 0, 1)
        mask[(r - g < 3) | (g - b < 3)] = 0
        # A thin horizontal toolbar edge can join adjacent cards after resizing,
        # or slice a single-pixel neutral seam across a card face.
        vertical = np.ones((3, 1), np.uint8)
        mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, vertical)
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, vertical)
        min_w, max_w = 75 * self.sx, 83 * self.sx
        min_h, max_h = 76 * self.sy, 84 * self.sy
        boxes: list[tuple[int, int, int, int]] = []
        for x, y, w, h in _rects(mask):
            if w < min_w or h < min_h:
                continue
            if w <= max_w and h <= max_h:
                boxes.append((x, y + 594, w, h))
            else:
                boxes.extend(self._split_card_blob(mask, x, y, w, h))
        boxes.sort()
        return boxes

    @staticmethod
    def _card_tile(frame, box):
        x, y, w, h = box
        return cv2.resize(frame[y:y + h, x:x + w], (80, 80), interpolation=cv2.INTER_LINEAR)

    def stacks(self, frame) -> list[Stack]:
        result: list[Stack] = []
        self.unidentified_cards = 0
        for box in self.card_boxes(frame):
            tile = self._card_tile(frame, box)
            match = self._identify(tile)
            if match is None:
                self.unidentified_cards += 1
            else:
                x, y, w, h = box
                result.append(Stack(self.names[match // 2], match % 2 == 0,
                                    self._count(tile), (x + w // 2, y + h // 2), (w, h)))
        return result

    def _identify(self, tile):
        # The artwork is offset by a few pixels inside each card, differently per species.
        crops = [cv2.resize(tile[y:y + 69, x:x + 69], (32, 32), interpolation=cv2.INTER_AREA)
                 for y in range(2, 10) for x in range(1, 11)]
        candidates = _features(np.stack(crops))
        dot = 2 * (candidates @ self.icons.T)
        score = (dot / (np.square(candidates).sum(1)[:, None] + self.energy)).max(axis=0)
        second, best = np.argsort(score)[-2:]
        if score[best] >= .90 and score[best] - score[second] >= .012:
            return int(best)
        return None

    def _count(self, tile) -> int | None:
        roi = tile[55:73, 34:73]
        mask = _mask(roi, (126, 143, 149), (186, 206, 215))
        # 丢弃残缺十位会把 31 读成 1。只忽略靠近上沿的图标像素和孤立噪点。
        boxes = []
        for x, y, w, h in _rects(mask):
            if y + h <= 2 or w * h <= 2:
                continue
            if not (9 <= h <= 15 and 2 <= w <= 11) or x == 0 or y == 0 or y + h >= len(mask):
                return None
            if boxes:
                px, py, pw, ph = boxes[-1]
                if abs(y - py) > 2 or abs(h - ph) > 2 or not 6 <= x + w / 2 - px - pw / 2 <= 13:
                    return None
            boxes.append((x, y, w, h))
        # A 1 is narrower and can sit half a pixel left of 27 on wide cards (e.g. 31).
        if not boxes or not 26 <= boxes[-1][0] + boxes[-1][2] / 2 <= 32:
            return None
        number = 0
        for x, y, w, h in boxes:
            digit = cv2.resize(roi[y:y + h, x:x + w, 1], (8, 12), interpolation=cv2.INTER_AREA)
            errors = np.abs(self.ui["digits"].astype(np.int16) - digit).mean(axis=(1, 2))
            idx = int(errors.argmin())
            other = errors[self.ui["labels"] != self.ui["labels"][idx]]
            if errors[idx] > 22 or other.min() - errors[idx] < 2:
                return None
            number = number * 10 + int(self.ui["labels"][idx])
        return number or None


@lru_cache(maxsize=2)
def vision_for(vertical_scale: float, horizontal_scale: float) -> FlowerVision:
    return FlowerVision(vertical_scale, horizontal_scale)


def read_page(vision: FlowerVision, frame) -> dict:
    """Read one normalized frame and return a serializable page description.

    A page has a progress indicator and at least one observable card. Unreadable
    cards are reported as counts; they are never guessed or silently turned into 0.
    """
    if vision.card_boxes(frame, highlighted=True):
        raise ValueError("花卡正在高亮，请将鼠标移出花卉栏后重试。")
    stacks = vision.stacks(frame)
    unidentified = int(getattr(vision, "unidentified_cards", 0) or 0)
    progress = vision.page_progress(frame)
    single_page = progress is None
    if single_page:
        if not vision.plausible_single_page(frame, stacks):
            raise ValueError("无法确认单页库存，请打开 星球建设 → 植物 → 花，返回最左页并等画面稳定后重试。")
        left, right, at_left, at_right = 0, 1280, True, True
    else:
        if not stacks:
            raise ValueError("没有识别到花卡；请确认已打开 星球建设 → 植物 → 花 页面，且画面没有被遮挡。")
        left, right = int(progress[0]), int(progress[1])
        at_left, at_right = left <= 39, right >= 1240
    cards = [
        {
            "flower": stack.name,
            "stage": "bud" if stack.bud else "plant",
            "count": int(stack.count) if stack.count is not None else None,
        }
        for stack in stacks
    ]
    return {
        "progress": {
            "left": left,
            "right": right,
            "width": 1280,
            "singlePage": single_page,
            "atLeft": at_left,
            "atRight": at_right,
        },
        "cards": cards,
        "unidentified": unidentified,
        "unreadable": unidentified + sum(1 for card in cards if card["count"] is None),
        "recognizedCards": len(cards),
    }
