import React, { useState, useEffect, useMemo } from 'react';
import { Platform, StyleSheet, useColorScheme, View } from 'react-native';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Provider as PaperProvider, useTheme } from 'react-native-paper';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';

// UI Components
import { HeaderRight } from './src/components/navigation';
import ApiErrorSnackbar from './src/components/ApiErrorSnackbar';
import ModeHeaderToggle from './src/components/ModeHeaderToggle';

// Tab home screens
import HomeScreen from './src/screens/timeline/HomeScreen';
import MapScreen from './src/screens/map/MapScreen';
import LibraryScreen from './src/screens/library/LibraryScreen';
import OverviewScreen from './src/screens/overview/OverviewScreen';
import AlbumsHomeScreen from './src/screens/albums/AlbumsHomeScreen';

// Detail screens
import RollDetailScreen from './src/screens/timeline/RollDetailScreen';
import SettingsScreen from './src/screens/settings/SettingsScreen';
import PairingScreen from './src/screens/settings/PairingScreen';
import PhotoViewScreen from './src/screens/viewing/PhotoViewScreen';
import FilmsScreen from './src/screens/library/FilmsScreen';
import FavoritesScreen from './src/screens/library/FavoritesScreen';
import RecentlyDeletedScreen from './src/screens/library/RecentlyDeletedScreen';
import CollectionsAlbumsScreen from './src/screens/albums/CollectionsAlbumsScreen';
import NegativeScreen from './src/screens/library/NegativeScreen';
import TagDetailScreen from './src/screens/library/TagDetailScreen';
import FilmRollsScreen from './src/screens/library/FilmRollsScreen';
import InventoryScreen from './src/screens/library/InventoryScreen';
import FilmItemDetailScreen from './src/screens/library/FilmItemDetailScreen';
import DigitalAlbumDetailScreen from './src/screens/library/DigitalAlbumDetailScreen';
import DigitalImportScreen from './src/screens/library/DigitalImportScreen';
import ShotLogScreen from './src/screens/shooting/ShotLogScreen';
import StatsScreen from './src/screens/library/StatsScreen';
import EquipmentScreen from './src/screens/library/EquipmentScreen';
import EquipmentRollsScreen from './src/screens/library/EquipmentRollsScreen';
import LocationDiagnosticScreen from './src/screens/settings/LocationDiagnosticScreen';
import AISettingsScreen from './src/screens/settings/AISettingsScreen';
import LocationPickerScreen from './src/screens/location/LocationPickerScreen';
import { LocationPickerProvider } from './src/context/LocationPickerContext';
import { AppModeProvider, useAppMode } from './src/context/AppModeContext';
import { ApiContext } from './src/context/ApiContext';
import { configureApi, loadAuthToken, setApiOnUnauthorized } from './src/api/client';
import appTheme, { appDarkTheme } from './src/theme';
import { useGalleryPalette } from './src/theme/gallery';
import type { MapProvider } from './src/context/ApiContext';
import { initLanguage, useT } from './src/i18n';

const RootStack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();
// Phase 2B: ref for programmatic navigation on 401 (setApiOnUnauthorized)
const navigationRef = createNavigationContainerRef<any>();
const OverviewStack = createNativeStackNavigator();
const TimelineStack = createNativeStackNavigator();
const MapStack = createNativeStackNavigator();
const AlbumsStack = createNativeStackNavigator();
const LibraryStack = createNativeStackNavigator();
const DEFAULT_SERVER_URL = 'https://filmgallery.cloud';

const stackScreenOptions = (theme: any) =>
  ({
    statusBarStyle: theme.dark ? 'light' : 'dark',
    navigationBarColor: theme.colors.background,
    headerShadowVisible: false,
    headerStyle: { backgroundColor: theme.colors.background },
    headerTintColor: theme.colors.primary,
    headerTitleStyle: { color: theme.colors.onSurface, fontFamily: Platform.select({ ios: 'Georgia', android: 'serif' }), fontWeight: '500' as const, fontSize: 21 },
    contentStyle: { backgroundColor: theme.colors.background },
  }) as any;

const styles = StyleSheet.create({
  headerRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 4,
  },
});

function OverviewStackScreen() {
  const theme = useTheme();
  const gallery = useGalleryPalette();
  const t = useT();
  return (
    <OverviewStack.Navigator screenOptions={stackScreenOptions(theme)}>
      <OverviewStack.Screen
        name="OverviewHome"
        component={OverviewScreen}
        options={{
          title: t('tab.overview'),
          headerTitle: 'FilmGallery',
          headerTitleAlign: 'left',
          headerShadowVisible: false,
          headerStyle: { backgroundColor: gallery.background },
          headerTitleStyle: { fontFamily: Platform.select({ ios: 'Georgia', android: 'serif' }), fontWeight: '500', fontSize: 25, color: gallery.text },
          headerRight: () => <ModeHeaderToggle labelled />,
        }}
      />
    </OverviewStack.Navigator>
  );
}

function TimelineStackScreen() {
  const { mode } = useAppMode();
  const theme = useTheme();
  const t = useT();
  return (
    <TimelineStack.Navigator screenOptions={stackScreenOptions(theme)}>
      <TimelineStack.Screen
        name="TimelineHome"
        component={HomeScreen}
        options={{
          title: t('tab.timeline'),
          headerRight: () => (
            <View style={styles.headerRightRow}>
              <ModeHeaderToggle />
              <HeaderRight showQuickMeter={mode === 'film'} showSettings={false} showAI />
            </View>
          ),
        }}
      />
    </TimelineStack.Navigator>
  );
}

function MapStackScreen() {
  const theme = useTheme();
  const t = useT();
  return (
    <MapStack.Navigator screenOptions={stackScreenOptions(theme)}>
      <MapStack.Screen
        name="MapHome"
        component={MapScreen}
        options={{
          title: t('tab.map'),
          headerTitle: t('title.photoMap'),
          headerRight: () => <HeaderRight showQuickMeter={false} showSettings={true} />,
        }}
      />
    </MapStack.Navigator>
  );
}

function AlbumsStackScreen() {
  const theme = useTheme();
  const t = useT();
  return (
    <AlbumsStack.Navigator screenOptions={stackScreenOptions(theme)}>
      <AlbumsStack.Screen
        name="AlbumsHome"
        component={AlbumsHomeScreen}
        options={{
          title: t('tab.albums'),
          headerTitle: t('tab.albums'),
          headerRight: () => (
            <View style={styles.headerRightRow}>
              <ModeHeaderToggle />
              <HeaderRight showQuickMeter={false} showSettings={true} />
            </View>
          ),
        }}
      />
    </AlbumsStack.Navigator>
  );
}

function LibraryStackScreen() {
  const theme = useTheme();
  const t = useT();
  return (
    <LibraryStack.Navigator screenOptions={stackScreenOptions(theme)}>
      <LibraryStack.Screen
        name="LibraryHome"
        component={LibraryScreen}
        options={{
          title: t('tab.more'),
          headerTitle: t('tab.more'),
          headerRight: () => (
            <View style={styles.headerRightRow}>
              <ModeHeaderToggle />
              <HeaderRight showQuickMeter={false} showSettings={true} />
            </View>
          ),
        }}
      />
      <LibraryStack.Screen
        name="Favorites"
        component={FavoritesScreen}
        options={{ title: t('title.favorites') }}
      />
      <LibraryStack.Screen name="RecentlyDeleted" component={RecentlyDeletedScreen} options={{ title: t('library.recentlyDeleted') }} />
      <LibraryStack.Screen
        name="Collections"
        component={CollectionsAlbumsScreen}
        options={{ title: t('title.collections') }}
      />
      <LibraryStack.Screen
        name="Equipment"
        component={EquipmentScreen}
        options={{ title: t('title.equipment') }}
      />
      <LibraryStack.Screen
        name="EquipmentRolls"
        component={EquipmentRollsScreen}
        options={({ route }) => ({ title: (route.params as any)?.name || t('title.equipmentRolls') })}
      />
      <LibraryStack.Screen
        name="Inventory"
        component={InventoryScreen}
        options={{ title: t('title.inventory') }}
      />
      <LibraryStack.Screen
        name="Stats"
        component={StatsScreen}
        options={{ title: t('title.stats') }}
      />
      <LibraryStack.Screen
        name="Films"
        component={FilmsScreen}
        options={{ title: t('title.filmCatalog') }}
      />
      <LibraryStack.Screen
        name="FilmRolls"
        component={FilmRollsScreen}
        options={({ route }) => ({ title: (route.params as any)?.filmName || t('title.filmRolls') })}
      />
      <LibraryStack.Screen
        name="FilmItemDetail"
        component={FilmItemDetailScreen}
        options={{ title: t('title.rollDetails') }}
      />
      <LibraryStack.Screen
        name="Negatives"
        component={NegativeScreen}
        options={{ title: t('title.negatives') }}
      />
    </LibraryStack.Navigator>
  );
}

function HomeTabs() {
  const gallery = useGalleryPalette();
  const insets = useSafeAreaInsets();
  const t = useT();
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => {
          let iconName: keyof typeof MaterialCommunityIcons.glyphMap;
          switch (route.name) {
            case 'Overview':
              iconName = focused ? 'home' : 'home-outline';
              break;
            case 'Timeline':
              iconName = focused ? 'movie-open' : 'movie-open-outline';
              break;
            case 'Albums':
              iconName = focused ? 'image-multiple' : 'image-multiple-outline';
              break;
            case 'Map':
              iconName = focused ? 'map' : 'map-outline';
              break;
            case 'Library':
              iconName = focused ? 'view-grid' : 'view-grid-outline';
              break;
            default:
              iconName = 'circle';
          }
          return <MaterialCommunityIcons name={iconName} size={size - 2} color={color} />;
        },
        tabBarActiveTintColor: gallery.accent,
        tabBarInactiveTintColor: gallery.secondary,
        tabBarStyle: {
          backgroundColor: gallery.background,
          borderTopColor: gallery.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 56 + insets.bottom,
          paddingBottom: Math.max(4, insets.bottom),
          paddingTop: 5,
          elevation: 0,
          shadowOpacity: 0,
        },
        tabBarLabelStyle: {
          fontSize: 12,
          fontWeight: '500',
          marginTop: 2,
        },
        headerShown: false,
      })}
    >
      <Tab.Screen name="Overview" component={OverviewStackScreen} options={{ title: t('tab.overview') }} />
      <Tab.Screen name="Timeline" component={TimelineStackScreen} options={{ title: t('tab.timeline') }} />
      <Tab.Screen name="Albums" component={AlbumsStackScreen} options={{ title: t('tab.albums') }} />
      <Tab.Screen
        name="Map"
        component={MapStackScreen}
        options={{ freezeOnBlur: true, title: t('tab.map') }}
      />
      <Tab.Screen name="Library" component={LibraryStackScreen} options={{ title: t('tab.more') }} />
    </Tab.Navigator>
  );
}

export default function App() {
  const [{ baseUrl, backupUrl }, setServers] = useState({ baseUrl: DEFAULT_SERVER_URL, backupUrl: '' });
  const setServerUrls = React.useCallback((primary: string, backup: string) => {
    configureApi(primary, backup);
    setServers({ baseUrl: primary, backupUrl: backup });
  }, []);
  const [loading, setLoading] = useState<boolean>(true);
  const systemAppearance = useColorScheme();
  const [darkOverride, setDarkMode] = useState<boolean | null>(null);
  const darkMode = darkOverride ?? (systemAppearance === 'dark');
  const [mapProvider, setMapProvider] = useState<MapProvider>('osm');
  const [amapKey, setAmapKey] = useState<string>('');

  const t = useT();

  useEffect(() => {
    // CRITICAL: configureApi must run BEFORE setLoading(false) so screens see
    // the correct baseUrl on their first fetch (fixes timing race that caused
    // "Network request failed" on initial load).
    Promise.all([
      AsyncStorage.getItem('api_base_url'),
      AsyncStorage.getItem('api_backup_url'),
      AsyncStorage.getItem('theme_dark'),
      AsyncStorage.getItem('map_provider'),
      AsyncStorage.getItem('amap_key'),
      initLanguage(),
    ]).then(async ([url, backup, themeDark, savedProvider, savedAmapKey]) => {
      const serverUrl = url || DEFAULT_SERVER_URL;
      setServerUrls(serverUrl, backup || '');
      // Phase 2B: restore auth token + wire 401 → pairing screen
      await loadAuthToken();
      setApiOnUnauthorized(() => {
        navigationRef.current?.navigate('Pairing');
      });
      if (themeDark === 'true' || themeDark === 'false') setDarkMode(themeDark === 'true');
      if (savedProvider === 'osm' || savedProvider === 'amap') setMapProvider(savedProvider);
      if (savedAmapKey) setAmapKey(savedAmapKey);
      setLoading(false);
    });
  }, [setServerUrls]);

  const apiContextValue = useMemo(
    () => ({
      baseUrl,
      backupUrl,
      setServerUrls,
      darkMode,
      setDarkMode,
      mapProvider,
      setMapProvider,
      amapKey,
      setAmapKey,
    }),
    [baseUrl, backupUrl, setServerUrls, darkMode, mapProvider, amapKey],
  );

  if (loading) return null;

  const themeToUse = darkMode ? appDarkTheme : appTheme;

  return (
    <ApiContext.Provider value={apiContextValue}>
      <AppModeProvider>
        <PaperProvider theme={themeToUse as any}>
          <SafeAreaProvider>
          <GestureHandlerRootView style={{ flex: 1 }}>
          <NavigationContainer ref={navigationRef} theme={themeToUse as any}>
            <LocationPickerProvider>
            <RootStack.Navigator
              initialRouteName="Main"
              screenOptions={stackScreenOptions(themeToUse)}
            >
              <RootStack.Screen
                name="Main"
                component={HomeTabs}
                options={{ headerShown: false }}
              />
              {/* Shared detail screens (reachable from any tab) */}
              <RootStack.Screen
                name="DigitalAlbumDetail"
                component={DigitalAlbumDetailScreen}
                options={{ title: t('tab.albums') }}
              />
              <RootStack.Screen
                name="RollDetail"
                component={RollDetailScreen}
                options={{ title: t('title.filmRolls') }}
              />
              <RootStack.Screen
                name="TagDetail"
                component={TagDetailScreen}
                options={({ route }) => ({ title: (route.params as any)?.tagName || t('title.tagDetails') })}
              />
              <RootStack.Screen
                name="DigitalImport"
                component={DigitalImportScreen}
                options={{ title: t('digital.import.title') }}
              />
              {/* Full-screen / modal flows */}
              <RootStack.Screen
                name="PhotoView"
                component={PhotoViewScreen}
                options={{ title: t('title.photo'), headerShown: false, presentation: 'fullScreenModal', statusBarStyle: 'light', navigationBarColor: '#141311' }}
              />
              <RootStack.Screen
                name="ShotLog"
                component={ShotLogScreen}
                options={{ title: t('title.shotLog'), presentation: 'fullScreenModal' }}
              />
              {/* Settings group */}
              <RootStack.Screen
                name="Settings"
                component={SettingsScreen}
                options={{ title: t('title.settings') }}
              />
              <RootStack.Screen
                name="AISettings"
                component={AISettingsScreen}
                options={{ title: t('settings.aiAssistant') }}
              />
              <RootStack.Screen
                name="LocationDiagnostic"
                component={LocationDiagnosticScreen}
                options={{ title: t('settings.locationDiag') }}
              />
              <RootStack.Screen
                name="Pairing"
                component={PairingScreen}
                options={{ title: t('settings.pairing') }}
              />
              <RootStack.Screen
                name="LocationPicker"
                component={LocationPickerScreen}
                options={{ presentation: 'fullScreenModal', headerShown: false }}
              />
            </RootStack.Navigator>
            </LocationPickerProvider>
            <StatusBar style={darkMode ? 'light' : 'dark'} />
            <ApiErrorSnackbar />
          </NavigationContainer>
          </GestureHandlerRootView>
          </SafeAreaProvider>
        </PaperProvider>
      </AppModeProvider>
    </ApiContext.Provider>
  );
}
