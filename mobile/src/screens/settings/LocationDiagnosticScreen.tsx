/**
 * Location Diagnostic Screen
 * For debugging location issues on HyperOS/MIUI devices
 */

import React, { useState } from 'react';
import { View, ScrollView, StyleSheet } from 'react-native';
import { Text, Button, useTheme } from 'react-native-paper';
import { useT } from '../../i18n';
import locationService from '../../services/locationService.native';

export default function LocationDiagnosticScreen() {
  const theme = useTheme();
  const t = useT();
  const [logOpen, setLogOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<any>(null);
  const [locationResult, setLocationResult] = useState<any>(null);
  const [testing, setTesting] = useState(false);
  const [log, setLog] = useState<any[]>([]);
  
  const runDiagnostics = async () => {
    setTesting(true);
    setLog([]);
    setLogOpen(false);
    setDiagnostics(null);
    setLocationResult(null);
    
    try {
      const result = await locationService.getLocation();
      setLocationResult(result);
      setDiagnostics(await locationService.getDiagnostics());
      
      // Get log
      setLog(locationService.getLog());
    } catch (e) {
      setLocationResult({ success: false, error: (e as Error).message });
    } finally {
      setTesting(false);
    }
  };
  
  const panelStyle = [styles.panel, { backgroundColor: theme.colors.surface, borderColor: theme.colors.outlineVariant }];
  const row = (label: string, value: unknown) => (
    <View style={styles.row}>
      <Text style={[styles.label, { color: theme.colors.onSurfaceVariant }]}>{label}</Text>
      <Text selectable style={styles.value}>{typeof value === 'boolean' ? t(value ? 'diag.on' : 'diag.off') : String(value ?? '—')}</Text>
    </View>
  );

  return (
    <ScrollView style={{ backgroundColor: theme.colors.background }} contentContainerStyle={styles.content}>
      <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>{t('settings.locationDiagHint')}</Text>
      {diagnostics && <View style={panelStyle}>
        <Text accessibilityRole="header" style={styles.heading}>{t('diag.permissions')}</Text>
        {row(t('diag.foreground'), diagnostics.permissionStatus)}
        {row(t('diag.background'), diagnostics.backgroundPermission)}
        {row(t('diag.services'), diagnostics.servicesEnabled)}
        {diagnostics.providerStatus && <>
          {row(t('diag.gps'), diagnostics.providerStatus.gpsAvailable)}
          {row(t('diag.network'), diagnostics.providerStatus.networkAvailable)}
          {row(t('diag.backgroundMode'), diagnostics.providerStatus.backgroundModeEnabled)}
        </>}
      </View>}
      {locationResult && <View style={panelStyle}>
        <Text accessibilityRole="header" style={styles.heading}>{t('diag.result')}</Text>
        {locationResult.success ? <>
          {row(t('diag.source'), locationResult.source)}
          {row(t('diag.coordinates'), `${locationResult.coords.latitude.toFixed(6)}, ${locationResult.coords.longitude.toFixed(6)}`)}
          {locationResult.coords.accuracy != null && row(t('diag.accuracy'), `±${locationResult.coords.accuracy.toFixed(0)} m`)}
        </> : <>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.error }}>{locationResult.error}</Text>
          {locationResult.errors && <>
            {row(t('diag.watch'), locationResult.errors.watch)}
            {row(t('diag.current'), locationResult.errors.current)}
          </>}
          <Button mode="outlined" onPress={() => locationService.showGuidance(locationResult.error)}>{t('diag.guidance')}</Button>
        </>}
      </View>}
      {log.length > 0 && <View style={panelStyle}>
        <Button icon={logOpen ? 'chevron-up' : 'chevron-down'} accessibilityState={{ expanded: logOpen }}
          onPress={() => setLogOpen(value => !value)}>{t('diag.logs')}</Button>
        {logOpen && <Text selectable style={[styles.logs, { color: theme.colors.onSurfaceVariant }]}>{log.join('\n')}</Text>}
      </View>}
      <Button mode="contained" onPress={runDiagnostics} loading={testing} disabled={testing}>{t(testing ? 'diag.running' : 'diag.run')}</Button>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 40, gap: 12 },
  panel: { padding: 14, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, gap: 6 },
  heading: { fontFamily: 'serif', fontSize: 17, marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, paddingVertical: 4 },
  label: { flex: 1, fontSize: 13 },
  value: { flexShrink: 1, fontSize: 13, textAlign: 'right', fontVariant: ['tabular-nums'] },
  logs: { fontFamily: 'monospace', fontSize: 12 },
});
