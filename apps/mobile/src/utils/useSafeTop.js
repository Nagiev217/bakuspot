// Верхний отступ под системную зону — чёлку, Dynamic Island, статус-бар Android.
// Раньше экраны держали paddingTop: 56 — это вырез iPhone с чёлкой (44pt) + 12:
// на Dynamic Island (59pt) заголовок прижимался к системной зоне, а на Android
// и iPhone с кнопкой Home сверху оставалась лишняя пустота.
// extra — зазор между системной зоной и контентом (56 → 12, 52 → 8).
import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// Модальный экран на iOS — карточка-шторка, она уже начинается ниже статус-бара,
// поэтому вырез не прибавляем, оставляем только зазор от верхнего края карточки.
const IOS_SHEET_TOP = 20;

export function useSafeTop(extra = 12, { modal = false } = {}) {
  const { top } = useSafeAreaInsets();
  if (modal && Platform.OS === 'ios') return IOS_SHEET_TOP + Math.max(0, extra - 8);
  return top + extra;
}
