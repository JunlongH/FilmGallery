import 'react-native';

declare module 'react-native' {
  interface ViewProps {
    experimental_accessibilityOrder?: string[];
  }

  interface TouchableOpacityProps {
    nativeID?: string;
  }
}
