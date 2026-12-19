import { useContext } from 'react';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

export function useGalleryBottomPadding() {
  const tabHeight = useContext(BottomTabBarHeightContext);
  const insets = useContext(SafeAreaInsetsContext);
  return 16 + (tabHeight ? 0 : insets?.bottom ?? 0);
}
