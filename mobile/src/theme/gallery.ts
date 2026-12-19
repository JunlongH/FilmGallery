import { useTheme } from 'react-native-paper';

export const galleryLight = {
  background: '#F8F5EF', surface: '#FFFCF7', mutedSurface: '#EFEAE1',
  text: '#25221E', secondary: '#625C53', border: '#CFC7B9',
  accent: '#995810', onAccent: '#FFFFFF',
};

export const galleryDark = {
  background: '#181715', surface: '#211F1C', mutedSurface: '#2C2925',
  text: '#F5F0E7', secondary: '#C2B9AA', border: '#534D43',
  accent: '#E5B16D', onAccent: '#271B0D',
};

export function useGalleryPalette() {
  return useTheme().dark ? galleryDark : galleryLight;
}
