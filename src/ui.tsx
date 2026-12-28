import { flowers } from './data';
import type { Phase, Save } from './model';

export type Page =
  | 'home'
  | 'planner'
  | 'stock'
  | 'daily'
  | 'album'
  | 'more'
  | 'recipes'
  | 'history'
  | 'settings';

export type Props = {
  s: Save;
  update: (s: Save) => void;
  commit: (next: Save, beforeReorder?: Save) => Promise<boolean>;
  go: (p: Page) => void;
  notify: (message: string) => void;
  generate: (s: Save, phase?: Phase) => void;
  busy: boolean;
};

type BloomType =
  | 'sunflower'
  | 'daisy'
  | 'cosmos'
  | 'rose'
  | 'tulip'
  | 'lily'
  | 'hydrangea'
  | 'bell'
  | 'lavender'
  | 'pansy'
  | 'dandelion'
  | 'blossom';

const FLOWER_BY_ID = new Map(flowers.map((flower) => [flower.id, flower] as const));
for (const flower of flowers) {
  for (const alias of flower.aliases ?? []) {
    if (!FLOWER_BY_ID.has(alias)) FLOWER_BY_ID.set(alias, flower);
  }
}

const FALLBACK_COLORS = ['#e78d70', '#e7b45a', '#d891b4', '#8bafdf', '#b294d4', '#7fbd8a', '#efece2'];

function hashText(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function normalizeHex(value: string | undefined): string | null {
  if (!value) return null;
  const text = value.trim();
  if (/^#[0-9a-fA-F]{3}$/.test(text)) {
    return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`;
  }
  if (/^#[0-9a-fA-F]{6}$/.test(text)) return text;
  if (/^#[0-9a-fA-F]{8}$/.test(text)) return text.slice(0, 7);
  return null;
}

function isLightHex(hex: string): boolean {
  const raw = hex.replace('#', '');
  if (raw.length !== 6) return true;
  const red = Number.parseInt(raw.slice(0, 2), 16);
  const green = Number.parseInt(raw.slice(2, 4), 16);
  const blue = Number.parseInt(raw.slice(4, 6), 16);
  const luminance = (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
  return luminance > 0.72;
}

function resolveType(text: string): BloomType {
  const value = text.toLowerCase();
  if (value.includes('向日葵') || value.includes('sunflower')) return 'sunflower';
  if (value.includes('波斯菊') || value.includes('秋英') || value.includes('cosmos')) return 'cosmos';
  if (value.includes('雏菊') || value.includes('玛格丽特') || value.includes('daisy') || value.includes('菊')) {
    return 'daisy';
  }
  if (value.includes('玫瑰') || value.includes('月季') || value.includes('蔷薇') || value.includes('rose')) {
    return 'rose';
  }
  if (value.includes('郁金香') || value.includes('tulip')) return 'tulip';
  if (value.includes('百合') || value.includes('lily')) return 'lily';
  if (value.includes('绣球') || value.includes('hydrangea')) return 'hydrangea';
  if (value.includes('铃兰') || value.includes('lily of the valley')) return 'bell';
  if (value.includes('薰衣草') || value.includes('风信子') || value.includes('lavender') || value.includes('hyacinth')) {
    return 'lavender';
  }
  if (value.includes('三色堇') || value.includes('角堇') || value.includes('堇') || value.includes('pansy') || value.includes('viola')) {
    return 'pansy';
  }
  if (value.includes('蒲公英') || value.includes('dandelion')) return 'dandelion';
  return 'blossom';
}

type PetalRingOptions = {
  count: number;
  rx: number;
  ry: number;
  distance: number;
  fill: string;
  stroke: string;
  rotateOffset?: number;
  opacity?: number;
  centerX?: number;
  centerY?: number;
};

function petalRing({
  count,
  rx,
  ry,
  distance,
  fill,
  stroke,
  rotateOffset = 0,
  opacity = 1,
  centerX = 32,
  centerY = 25,
}: PetalRingOptions) {
  const step = 360 / count;
  return Array.from({ length: count }, (_, index) => {
    const angle = index * step + rotateOffset;
    return (
      <ellipse
        key={`petal-${index}`}
        cx={centerX}
        cy={centerY - distance}
        rx={rx}
        ry={ry}
        fill={fill}
        stroke={stroke}
        strokeWidth="1.05"
        opacity={opacity}
        transform={`rotate(${angle} ${centerX} ${centerY})`}
      />
    );
  });
}

function StemAndLeaves() {
  return (
    <g>
      <path
        d="M32 57 C31.4 49 31.4 39 32 29"
        fill="none"
        stroke="#4b7d55"
        strokeWidth="2.6"
        strokeLinecap="round"
      />
      <path
        d="M32 50.5 C25.8 50.8 21.2 47.6 18.8 43.5 C24.4 42.7 29.3 45 32 50.5Z"
        fill="#5f9567"
        stroke="#3e6c49"
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
      <path
        d="M32 45.6 C37.8 45.5 42.2 42.8 44.7 38.8 C39.3 38.1 34.7 40.1 32 45.6Z"
        fill="#78aa77"
        stroke="#4c7d54"
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
      <path d="M31.8 50.2 C27.2 48.8 23.6 46.2 21.2 43.4" fill="none" stroke="#3e6c49" strokeWidth="0.55" opacity="0.5" />
      <path d="M32.2 45.5 C36.2 43.8 39.4 41.7 42 39.2" fill="none" stroke="#4c7d54" strokeWidth="0.55" opacity="0.5" />
    </g>
  );
}

function FlowerArt({ type, hex, stroke }: { type: BloomType; hex: string; stroke: string }) {
  if (type === 'sunflower') {
    return (
      <g>
        {petalRing({
          count: 16,
          rx: 4.1,
          ry: 9.2,
          distance: 13.4,
          fill: hex,
          stroke,
          rotateOffset: 11.25,
        })}
        {petalRing({
          count: 16,
          rx: 3.1,
          ry: 8.1,
          distance: 12.1,
          fill: hex,
          stroke,
          rotateOffset: 0,
          opacity: 0.9,
        })}
        <circle cx="32" cy="25" r="8.8" fill="#6c472a" stroke="#4c3120" strokeWidth="1.1" />
        <circle cx="32" cy="25" r="6.1" fill="#8b5b35" />
        <circle cx="29.3" cy="22.2" r="1.45" fill="#edc996" opacity="0.55" />
        <circle cx="35.1" cy="28.2" r="1" fill="#56361f" opacity="0.55" />
        <circle cx="30" cy="29.0" r="0.9" fill="#56361f" opacity="0.45" />
      </g>
    );
  }

  if (type === 'daisy') {
    return (
      <g>
        {petalRing({ count: 14, rx: 2.8, ry: 8.4, distance: 12.2, fill: hex, stroke })}
        {petalRing({
          count: 12,
          rx: 2.1,
          ry: 6.2,
          distance: 10.4,
          fill: hex,
          stroke,
          rotateOffset: 15,
          opacity: 0.94,
        })}
        <circle cx="32" cy="25" r="5.5" fill="#eab444" stroke="#c5912f" strokeWidth="1" />
        <circle cx="32" cy="25" r="2.8" fill="#f5d372" />
      </g>
    );
  }

  if (type === 'cosmos') {
    return (
      <g>
        {petalRing({ count: 8, rx: 5.3, ry: 9.3, distance: 11.8, fill: hex, stroke, rotateOffset: 22.5 })}
        {petalRing({
          count: 8,
          rx: 2.6,
          ry: 5.8,
          distance: 8.6,
          fill: hex,
          stroke,
          rotateOffset: 0,
          opacity: 0.85,
        })}
        <circle cx="32" cy="25" r="4.5" fill="#e7b640" stroke="#bd8a2c" strokeWidth="1" />
        <circle cx="32" cy="25" r="1.8" fill="#f7da85" />
        <circle cx="30.7" cy="24" r="0.55" fill="#9a6a21" />
        <circle cx="33.2" cy="26.1" r="0.55" fill="#9a6a21" />
      </g>
    );
  }

  if (type === 'rose') {
    return (
      <g>
        {petalRing({ count: 6, rx: 6.2, ry: 7.8, distance: 9.8, fill: hex, stroke })}
        {petalRing({
          count: 5,
          rx: 4.7,
          ry: 5.9,
          distance: 6.2,
          fill: hex,
          stroke,
          rotateOffset: 36,
          opacity: 0.96,
        })}
        <circle cx="32" cy="25" r="4.2" fill={hex} stroke={stroke} strokeWidth="0.9" />
        <path
          d="M32 22.3 C34.4 22.3 35.7 23.9 35.7 25.8 C35.7 27.9 33.8 29 32 29 C29.8 29 28.4 27.5 28.4 25.8 C28.4 24.7 28.9 23.8 29.7 23.1"
          fill="none"
          stroke={stroke}
          strokeWidth="1"
          strokeLinecap="round"
        />
        <path
          d="M32 24.4 C33.1 24.4 33.8 25.2 33.8 26.1 C33.8 27.1 32.9 27.7 32 27.7 C31 27.7 30.3 27.1 30.3 26.2"
          fill="none"
          stroke={stroke}
          strokeWidth="0.8"
          strokeLinecap="round"
          opacity="0.75"
        />
      </g>
    );
  }

  if (type === 'tulip') {
    return (
      <g>
        <path
          d="M32 44.5 C24.4 43.2 20.4 36.7 21 27 C22.8 29 24.3 30.9 25.5 33.1 C26 24 28.2 18 32 14.4 C35.8 18 38 24 38.5 33.1 C39.7 30.9 41.2 29 43 27 C43.6 36.7 39.6 43.2 32 44.5Z"
          fill={hex}
          stroke={stroke}
          strokeWidth="1.1"
          strokeLinejoin="round"
        />
        <path
          d="M32 19.5 C29.8 24 28.9 29.5 29.2 35.2 C29.3 38.7 30.4 41.3 32 43.6 C33.6 41.3 34.7 38.7 34.8 35.2 C35.1 29.5 34.2 24 32 19.5Z"
          fill="#ffffff"
          opacity="0.18"
          stroke={stroke}
          strokeWidth="0.6"
        />
        <path d="M25.5 33.4 C24.8 35.5 24.6 37.5 25 39.4" fill="none" stroke={stroke} strokeWidth="0.7" strokeLinecap="round" opacity="0.6" />
        <path d="M38.5 33.4 C39.2 35.5 39.4 37.5 39 39.4" fill="none" stroke={stroke} strokeWidth="0.7" strokeLinecap="round" opacity="0.6" />
        <circle cx="32" cy="35.2" r="2.1" fill="#e6b541" stroke="#bb8628" strokeWidth="0.65" />
        <circle cx="31.3" cy="34.5" r="0.7" fill="#f8df99" opacity="0.85" />
      </g>
    );
  }

  if (type === 'lily') {
    return (
      <g>
        {Array.from({ length: 6 }, (_, index) => (
          <g key={`lily-${index}`} transform={`rotate(${index * 60} 32 25)`}>
            <path
              d="M32 25 C28.2 19.2 28 10.4 32 4.2 C36 10.4 35.8 19.2 32 25Z"
              fill={hex}
              stroke={stroke}
              strokeWidth="1"
              strokeLinejoin="round"
            />
            <path d="M32 21 C31 16 31 11 32 7.4 C33 11 33 16 32 21Z" fill="#ffffff" opacity="0.24" />
            <path d="M32 22.8 L32 10.6" fill="none" stroke={stroke} strokeWidth="0.55" opacity="0.55" />
          </g>
        ))}
        <circle cx="32" cy="25" r="4.2" fill="#d9a640" stroke="#b6832b" strokeWidth="0.9" />
        {Array.from({ length: 6 }, (_, index) => {
          const angle = (index * 60 * Math.PI) / 180;
          return (
            <circle
              key={`lily-dot-${index}`}
              cx={32 + Math.cos(angle) * 2.7}
              cy={25 + Math.sin(angle) * 2.7}
              r="0.8"
              fill="#8f6223"
            />
          );
        })}
      </g>
    );
  }

  if (type === 'hydrangea') {
    const florets = [
      { cx: 32, cy: 24.5, radius: 5.2 },
      { cx: 24.4, cy: 20, radius: 4.1 },
      { cx: 39.6, cy: 20, radius: 4.1 },
      { cx: 23.4, cy: 29.2, radius: 4 },
      { cx: 40.6, cy: 29.2, radius: 4 },
      { cx: 32, cy: 14.8, radius: 4.2 },
      { cx: 27.2, cy: 34, radius: 3.8 },
      { cx: 36.8, cy: 34, radius: 3.8 },
      { cx: 32, cy: 34.6, radius: 3.9 },
    ];
    return (
      <g>
        {florets.map((floret, index) => (
          <g key={`floret-${index}`}>
            {[0, 90, 180, 270].map((angle) => (
              <circle
                key={`floret-${index}-${angle}`}
                cx={floret.cx + Math.cos((angle * Math.PI) / 180) * floret.radius * 0.52}
                cy={floret.cy + Math.sin((angle * Math.PI) / 180) * floret.radius * 0.52}
                r={floret.radius * 0.5}
                fill={hex}
                stroke={stroke}
                strokeWidth="0.75"
              />
            ))}
            <circle cx={floret.cx} cy={floret.cy} r={floret.radius * 0.27} fill="#f4e7a7" stroke={stroke} strokeWidth="0.45" />
          </g>
        ))}
      </g>
    );
  }

  if (type === 'bell') {
    const bellPath =
      'M -5 0 C -5 -3.8 -2.8 -7 0 -7 C 2.8 -7 5 -3.8 5 0 C 3.5 1.1 2.1 0.5 0 1.4 C -2.1 0.5 -3.5 1.1 -5 0Z';
    return (
      <g>
        <path d="M32 32 C31 22 35 15 43 13" fill="none" stroke="#4b7d55" strokeWidth="2" strokeLinecap="round" />
        <path d="M32 26 C27.8 19.8 23.4 19.4 20.4 23.4" fill="none" stroke="#4b7d55" strokeWidth="1.8" strokeLinecap="round" />
        <path d="M35.5 18.5 C35.2 23.2 33.6 27.2 31.6 30" fill="none" stroke="#4b7d55" strokeWidth="1.5" strokeLinecap="round" />
        <g transform="translate(20.4 26.2) rotate(8)">
          <path d={bellPath} fill={hex} stroke={stroke} strokeWidth="1" strokeLinejoin="round" />
          <circle cx="0" cy="1.7" r="0.9" fill="#e7c26d" />
        </g>
        <g transform="translate(31.6 33.4)">
          <path d={bellPath} fill={hex} stroke={stroke} strokeWidth="1" strokeLinejoin="round" />
          <circle cx="0" cy="1.7" r="0.9" fill="#e7c26d" />
        </g>
        <g transform="translate(43 15.2) rotate(-10)">
          <path d={bellPath} fill={hex} stroke={stroke} strokeWidth="1" strokeLinejoin="round" />
          <circle cx="0" cy="1.7" r="0.9" fill="#e7c26d" />
        </g>
      </g>
    );
  }

  if (type === 'lavender') {
    return (
      <g>
        {Array.from({ length: 12 }, (_, index) => {
          const y = 33 - index * 2.15;
          const side = index % 2 === 0 ? -1 : 1;
          const spread = index < 3 ? 2.9 : Math.max(1.6, 2.9 - index * 0.1);
          const x = 32 + side * spread;
          const rx = Math.max(1.7, 2.7 - index * 0.06);
          const ry = Math.max(2.5, 3.7 - index * 0.06);
          return (
            <ellipse
              key={`lavender-${index}`}
              cx={x}
              cy={y}
              rx={rx}
              ry={ry}
              fill={hex}
              stroke={stroke}
              strokeWidth="0.72"
              opacity={0.95}
              transform={`rotate(${side * -20} ${x} ${y})`}
            />
          );
        })}
        <ellipse cx="32" cy="9.3" rx="2.5" ry="3.9" fill={hex} stroke={stroke} strokeWidth="0.78" />
        <ellipse cx="30.1" cy="13.2" rx="2.2" ry="3.2" fill={hex} stroke={stroke} strokeWidth="0.7" opacity="0.92" />
        <ellipse cx="33.9" cy="13.2" rx="2.2" ry="3.2" fill={hex} stroke={stroke} strokeWidth="0.7" opacity="0.92" />
      </g>
    );
  }

  if (type === 'pansy') {
    return (
      <g>
        <ellipse cx="25.5" cy="20" rx="6.3" ry="7.4" fill={hex} stroke={stroke} strokeWidth="1" transform="rotate(-20 25.5 20)" />
        <ellipse cx="38.5" cy="20" rx="6.3" ry="7.4" fill={hex} stroke={stroke} strokeWidth="1" transform="rotate(20 38.5 20)" />
        <ellipse cx="23.8" cy="30" rx="5.8" ry="6.9" fill={hex} stroke={stroke} strokeWidth="1" transform="rotate(15 23.8 30)" />
        <ellipse cx="40.2" cy="30" rx="5.8" ry="6.9" fill={hex} stroke={stroke} strokeWidth="1" transform="rotate(-15 40.2 30)" />
        <ellipse cx="32" cy="34" rx="6.7" ry="6.2" fill={hex} stroke={stroke} strokeWidth="1" />
        <ellipse cx="32" cy="26.2" rx="4.1" ry="3.5" fill="#eab63e" stroke="#b9872a" strokeWidth="0.8" />
        <circle cx="32" cy="26.2" r="1.35" fill="#6f4c1c" />
        <path d="M32 22.8 L32 18.2 M28.8 27.2 L25.2 29.4 M35.2 27.2 L38.8 29.4" fill="none" stroke={stroke} strokeWidth="0.7" opacity="0.42" strokeLinecap="round" />
      </g>
    );
  }

  if (type === 'dandelion') {
    return (
      <g>
        {Array.from({ length: 22 }, (_, index) => (
          <g key={`dandelion-${index}`} transform={`rotate(${(index * 360) / 22} 32 25)`}>
            <line x1="32" y1="17.2" x2="32" y2="7.2" stroke={hex} strokeWidth="1.15" strokeLinecap="round" opacity="0.92" />
            <circle cx="32" cy="6.2" r="1.45" fill={hex} stroke={stroke} strokeWidth="0.55" />
          </g>
        ))}
        {Array.from({ length: 14 }, (_, index) => (
          <g key={`dandelion-inner-${index}`} transform={`rotate(${(index * 360) / 14 + 12} 32 25)`}>
            <line x1="32" y1="19.6" x2="32" y2="12.4" stroke={hex} strokeWidth="1" strokeLinecap="round" opacity="0.85" />
            <circle cx="32" cy="11.6" r="1.15" fill={hex} stroke={stroke} strokeWidth="0.45" />
          </g>
        ))}
        <circle cx="32" cy="25" r="5.2" fill="#d9a540" stroke="#b17f29" strokeWidth="1" />
        <circle cx="32" cy="25" r="1.8" fill="#f1d27e" opacity="0.8" />
      </g>
    );
  }

  return (
    <g>
      {petalRing({ count: 5, rx: 6.4, ry: 8.2, distance: 10.2, fill: hex, stroke, rotateOffset: 36 })}
      <circle cx="32" cy="25" r="4.3" fill="#e9b544" stroke="#bd8b2d" strokeWidth="0.95" />
      <circle cx="31" cy="23.9" r="1.1" fill="#f6dc93" opacity="0.8" />
    </g>
  );
}

export function Bloom({ id, size = 32 }: { id: string; size?: number }) {
  const found = FLOWER_BY_ID.get(id);
  const fallbackColor = FALLBACK_COLORS[hashText(id) % FALLBACK_COLORS.length] ?? '#e78d70';
  const hex = normalizeHex(found?.hex) ?? fallbackColor;
  const typeText = `${found?.id ?? ''} ${found?.species ?? ''} ${id}`;
  const type = resolveType(typeText);
  const light = isLightHex(hex);
  const stroke = light ? '#5f7468' : 'rgba(32, 62, 52, 0.28)';

  return (
    <svg
      className="pf-bloom"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label={id}
      focusable="false"
    >
      <StemAndLeaves />
      <FlowerArt type={type} hex={hex} stroke={stroke} />
    </svg>
  );
}
