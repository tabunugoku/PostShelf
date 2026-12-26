import { t } from './strings';
import { ALL_FOLDER_ID, INBOX_ID, UNKNOWN_ACCOUNT_ID, type Account, type Folder } from './libraryModels';
export * from './libraryModels';

/** 表示名: 「@handle」。未設定アカウントは t() で解決する */
export const accountLabel = (a: Pick<Account, 'id' | 'handle'>): string =>
  a.id === UNKNOWN_ACCOUNT_ID ? t('accountUnknownName') : `@${a.handle}`;

const ICON_KEYS: Record<string, string> = {
  'ti-folder': 'iconFolder', 'ti-star': 'iconStar', 'ti-code': 'iconCode', 'ti-book': 'iconBook', 'ti-bulb': 'iconBulb',
  'ti-heart': 'iconHeart', 'ti-photo': 'iconPhoto', 'ti-briefcase': 'iconBriefcase', 'ti-music': 'iconMusic', 'ti-movie': 'iconMovie',
  'ti-palette': 'iconPalette',
  'ti-brush': 'iconBrush',
  'ti-pencil': 'iconPencil',
  'ti-camera': 'iconCamera',
  'ti-microphone': 'iconMicrophone',
  'ti-device-gamepad-2': 'iconGamepad',
  'ti-dice': 'iconDice',
  'ti-puzzle': 'iconPuzzle',
  'ti-trophy': 'iconTrophy',
  'ti-ghost': 'iconGhost',
  'ti-leaf': 'iconLeaf',
  'ti-paw': 'iconPaw',
  'ti-cat': 'iconCat',
  'ti-flame': 'iconFlame',
  'ti-moon': 'iconMoon',
  'ti-sun': 'iconSun',
  'ti-cloud': 'iconCloud',
  'ti-plane': 'iconPlane',
  'ti-bike': 'iconBike',
  'ti-coffee': 'iconCoffee',
  'ti-pizza': 'iconPizza',
  'ti-gift': 'iconGift',
  'ti-shopping-bag': 'iconShoppingBag',
  'ti-map-pin': 'iconMapPin',
  'ti-calendar': 'iconCalendar',
  'ti-clock': 'iconClock',
  'ti-tag': 'iconTag',
  'ti-flag': 'iconFlag',
  'ti-rocket': 'iconRocket',
  'ti-diamond': 'iconDiamond',
  'ti-sparkles': 'iconSparkles',
  'ti-world': 'iconWorld',
  'ti-ticket': 'iconTicket',
  'ti-planet': 'iconPlanet',
};
const COLOR_KEYS: Record<string, string> = {
  '#E24B4A': 'colorRed', '#BA7517': 'colorOrange', '#639922': 'colorGreen', '#1D9E75': 'colorTeal',
  '#378ADD': 'colorBlue', '#7F77DD': 'colorPurple', '#D4537E': 'colorPink', '#888780': 'colorGray',
};
/** アイコンボタンの読み上げ名 (クラス名の ti-star ではなく「星」)。知らないアイコンは ID のまま */
export const iconLabel = (icon: string): string => (ICON_KEYS[icon] ? t(ICON_KEYS[icon]) : icon);
/** 色のスウォッチの読み上げ名 (16 進数ではなく「赤」)。知らない色は値のまま */
export const colorLabel = (color: string): string => (COLOR_KEYS[color.toUpperCase()] ? t(COLOR_KEYS[color.toUpperCase()]) : color);

/** 表示名。組み込み「すべて」と、名前を保存していない「未分類」は t() で解決する */
export const displayName = (f: Folder): string =>
  f.id === ALL_FOLDER_ID ? t('allFolderName') : f.id === INBOX_ID && f.name === '' ? t('inboxName') : f.name;
