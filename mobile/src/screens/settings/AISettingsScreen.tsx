import React, { useCallback, useContext, useEffect, useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { ActivityIndicator, Button, Chip, Text, TextInput, useTheme } from 'react-native-paper';
import { useT } from '../../i18n';
import { ApiContext } from '../../context/ApiContext';
import { getAIConfig, getAIModels, testAIConnection, updateAIConfig } from '../../api/aiApi';

export default function AISettingsScreen() {
  const theme = useTheme();
  const t = useT();
  const { baseUrl } = useContext(ApiContext);

  const [config, setConfig] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<any>(null); // null | 'ok' | 'fail'
  const [models, setModels] = useState<any[]>([]);

  // 本地编辑状态
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [textModel, setTextModel] = useState('');
  const [visionModel, setVisionModel] = useState('');

  const loadConfig = useCallback(async () => {
    try {
      const data: any = await getAIConfig(baseUrl);
      setConfig(data);
      setApiBaseUrl(data.api_base_url || '');
      setTextModel(data.text_model || '');
      setVisionModel(data.vision_model || '');
      setApiKey(''); // 不回显
    } catch (err) {
      Alert.alert(t('ai.loadFailed'), (err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [baseUrl]);

  useEffect(() => { loadConfig(); }, [loadConfig]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const patch: any = { api_base_url: apiBaseUrl, text_model: textModel, vision_model: visionModel };
      if (apiKey) patch.api_key = apiKey;
      await updateAIConfig(baseUrl, patch);
      Alert.alert(t('settings.savedTitle'), t('ai.saved'));
      setApiKey('');
    } catch (err) {
      Alert.alert(t('ai.saveFailed'), (err as Error).message);
    } finally {
      setSaving(false);
    }
  }, [baseUrl, apiBaseUrl, apiKey, textModel, visionModel]);

  const handleTest = useCallback(async () => {
    setTesting(true);
    setTestResult(null);
    try {
      await testAIConnection(baseUrl);
      setTestResult('ok');
    } catch {
      setTestResult('fail');
    } finally {
      setTesting(false);
    }
  }, [baseUrl]);

  const handleRefreshModels = useCallback(async () => {
    try {
      const list = await getAIModels(baseUrl);
      setModels(Array.isArray(list?.models) ? list.models : []);
    } catch (err) {
      Alert.alert(t('ai.fetchModelsFailed'), (err as Error).message);
    }
  }, [baseUrl]);

  if (loading) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
        <ActivityIndicator />
      </View>
    );
  }

  const sectionStyle = { padding: 14, backgroundColor: theme.colors.surface, borderRadius: 12, borderColor: theme.colors.outlineVariant, borderWidth: 1 };
  const headingStyle = { fontSize: 17, fontFamily: 'serif', color: theme.colors.onSurface, marginBottom: 4 };
  const labelStyle = { fontSize: 13, fontWeight: '600' as const, color: theme.colors.onSurface, marginBottom: 4, marginTop: 16 };
  const hintStyle = { fontSize: 12, color: theme.colors.onSurfaceVariant, marginBottom: 8 };

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.background }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 12 }}>

      <View style={sectionStyle}>
        <Text accessibilityRole="header" style={headingStyle}>{t('ai.apiConnection')}</Text>
        <Text style={hintStyle}>{t('ai.apiHint')}</Text>

        <Text style={labelStyle}>{t('ai.apiUrl')}</Text>
        <TextInput
          mode="outlined"
          value={apiBaseUrl}
          onChangeText={setApiBaseUrl}
          placeholder="https://api.openai.com/v1"
          autoCapitalize="none"
          autoCorrect={false}
          dense
        />

        <Text style={labelStyle}>API Key</Text>
        <Text style={hintStyle}>{config?.api_key_set ? t('ai.keySet') : t('ai.keyUnset')}</Text>
        <TextInput
          mode="outlined"
          value={apiKey}
          onChangeText={setApiKey}
          placeholder={config?.api_key_set ? t('ai.keyKeepPlaceholder') : t('ai.keyPlaceholder')}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          dense
        />

        <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
          <Button
            mode="outlined"
            onPress={handleTest}
            loading={testing}
            style={{ flex: 1 }}
            textColor={theme.colors.primary}
          >
            {t('ai.testConnection')}
          </Button>
          {testResult && (
            <Chip
              icon={testResult === 'ok' ? 'check-circle' : 'close-circle'}
              style={{ backgroundColor: testResult === 'ok' ? theme.colors.primaryContainer : theme.colors.errorContainer }}
            >
              {testResult === 'ok' ? t('ai.connectOk') : t('ai.connectFail')}
            </Chip>
          )}
        </View>
      </View>
      <View style={sectionStyle}>
        <Text accessibilityRole="header" style={headingStyle}>{t('ai.modelSelect')}</Text>

        <Button mode="text" onPress={handleRefreshModels} compact style={{ alignSelf: 'flex-start' }}>
          {t('ai.refreshModels')}
        </Button>

        <Text style={labelStyle}>{t('ai.textModel')}</Text>
        <TextInput
          mode="outlined"
          value={textModel}
          onChangeText={setTextModel}
          placeholder="gpt-4o-mini"
          autoCapitalize="none"
          autoCorrect={false}
          dense
        />
        {models.length > 0 && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
            {models.slice(0, 10).map((m: any) => (
              <Chip key={m.id} compact onPress={() => setTextModel(m.id)}>{m.id}</Chip>
            ))}
          </View>
        )}

        <Text style={labelStyle}>{t('ai.visionModel')}</Text>
        <TextInput
          mode="outlined"
          value={visionModel}
          onChangeText={setVisionModel}
          placeholder="gpt-4o"
          autoCapitalize="none"
          autoCorrect={false}
          dense
        />
        {models.length > 0 && (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
            {models.slice(0, 10).map((m: any) => (
              <Chip key={m.id} compact onPress={() => setVisionModel(m.id)}>{m.id}</Chip>
            ))}
          </View>
        )}
      </View>
      {/* 保存 */}
      <Button
        mode="contained"
        onPress={handleSave}
        loading={saving}
        buttonColor={theme.colors.primary}
        style={{ marginTop: 0 }}
      >
        {t('ai.saveConfig')}
      </Button>

    </ScrollView>
  );
}
