import React, { useState, useCallback, useEffect } from 'react';
import { useT } from '../../i18n';
import { KeyboardAvoidingView, Platform, ScrollView, View, StyleSheet } from 'react-native';
import { Text, TextInput, Button, useTheme } from 'react-native-paper';
import { ApiContext } from '../../context/ApiContext';
import { useNavigation } from '@react-navigation/native';
import { api, saveAuthToken } from '../../api/client';

export default function PairingScreen() {
  const t = useT();
  const theme = useTheme();
  const { baseUrl } = React.useContext(ApiContext);
  const navigation = useNavigation<any>();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsLocalSetup, setNeedsLocalSetup] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(true);

  const refreshStatus = useCallback(async () => {
    setCheckingStatus(true);
    try {
      const status: any = await api.http.get('/api/auth/status');
      setNeedsLocalSetup(status?.configured === false && status?.can_setup === false);
    } catch {
      // Older or unreachable servers keep the existing sign-in flow.
      setNeedsLocalSetup(false);
    } finally { setCheckingStatus(false); }
  }, []);
  useEffect(() => { void refreshStatus(); }, [refreshStatus]);

  const handleConnect = useCallback(async () => {
    if (!username.trim() || password.length < 12) {
      setError(t('pair.invalid'));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res: any = await api.http.post('/api/auth/login', { username: username.trim(), password });
      if (!res?.token) throw new Error(t('pair.noToken'));
      await saveAuthToken(res.token);
      setPassword('');
      navigation.navigate('Main');
    } catch (e: any) {
      setError(e?.body?.error || e?.message || t('pair.failed'));
    } finally {
      setLoading(false);
    }
  }, [username, password, navigation, t]);

  const handleCancel = useCallback(() => navigation.goBack(), [navigation]);

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: theme.colors.background }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <View style={[styles.panel, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }]}>
          <Text selectable accessibilityRole="header" style={styles.title}>{baseUrl || t('pair.title')}</Text>
          <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>{t(needsLocalSetup ? 'pair.localSetup' : 'pair.hint')}</Text>
          {!needsLocalSetup && <>
            <TextInput mode="outlined" dense label={t('pair.username')} value={username} editable={!loading}
              onChangeText={setUsername} autoCapitalize="none" autoCorrect={false} autoComplete="username" />
            <TextInput mode="outlined" dense label={t('pair.password')} value={password} editable={!loading}
              onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete="current-password" />
          </>}
          {!!error && <Text accessibilityLiveRegion="polite" variant="bodySmall" style={{ color: theme.colors.error }}>{error}</Text>}
          <View style={styles.buttonRow}>
            <Button disabled={loading} onPress={handleCancel}>{t('common.cancel')}</Button>
            {needsLocalSetup ? <Button mode="contained" loading={checkingStatus} disabled={checkingStatus}
              onPress={refreshStatus}>{t('pair.refreshStatus')}</Button> :
              <Button mode="contained" loading={loading} disabled={loading || checkingStatus || !username.trim() || password.length < 12}
                onPress={handleConnect}>{t('pair.pair')}</Button>}
          </View>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, alignItems: 'center', padding: 16 },
  panel: { width: '100%', maxWidth: 480, gap: 12, padding: 16, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  title: { fontSize: 19, fontFamily: 'serif' },
  buttonRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
});
