import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, TextInput, TouchableOpacity, View, type KeyboardMetrics } from 'react-native';
import { ActivityIndicator, Button, Chip, IconButton, Text, useTheme } from 'react-native-paper';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Markdown from 'react-native-markdown-display';
import { ApiContext } from '../context/ApiContext';
import { useT, getLanguage } from '../i18n';
import { sendChatMessage, confirmAIAction } from '../api/aiApi';

const TOOL_COLLAPSE_THRESHOLD = 3;

// ─── Tool label map (覆盖全部 35 个工具) ───
const TOOL_LABELS_ZH: Record<string, string> = {
  search_photos:         '搜索照片',
  get_photo_detail:      '查看照片详情',
  get_roll_photos:       '获取胶卷照片',
  get_photo_neighbors:   '查找相邻照片',
  update_photo_metadata: '更新照片信息',
  batch_update_photos:   '批量更新照片',
  set_photo_rating:      '设置照片评分',
  toggle_photo_favorite: '收藏/取消收藏',
  delete_photo:          '删除照片',
  list_rolls:            '列出胶卷',
  get_roll_detail:       '查看胶卷详情',
  update_roll:           '更新胶卷信息',
  set_roll_cover:        '设置胶卷封面',
  set_roll_preset:       '应用预设',
  get_film_info:         '查询胶片信息',
  list_film_items:       '列出胶片库存',
  update_inventory_item: '更新库存项',
  record_film_purchase:  '记录购买',
  search_equipment:      '搜索器材',
  add_equipment:         '添加器材',
  update_equipment:      '更新器材',
  list_tags:             '列出标签',
  create_tag:            '创建标签',
  attach_tags:           '添加标签',
  detach_tags:           '移除标签',
  get_shot_log:          '查看拍摄记录',
  update_shot_log:       '更新拍摄记录',
  add_shot_log_entry:    '添加拍摄记录',
  get_stats:             '读取统计数据',
  analyze_shooting_patterns: '分析拍摄模式',
  cost_analysis:         '花费分析',
  equipment_usage_stats: '设备使用统计',
  get_render_params:     '查看渲染参数',
  suggest_render_params: '建议渲染参数',
  batch_apply_preset:    '批量应用预设',
};

const TOOL_LABELS_EN: Record<string, string> = {
  search_photos:           'Search photos',
  get_photo_detail:        'View photo details',
  get_roll_photos:         'Get roll photos',
  get_photo_neighbors:     'Find neighbor photos',
  update_photo_metadata:   'Update photo metadata',
  batch_update_photos:     'Batch update photos',
  set_photo_rating:        'Set photo rating',
  toggle_photo_favorite:   'Toggle favorite',
  delete_photo:            'Delete photo',
  list_rolls:              'List rolls',
  get_roll_detail:         'View roll details',
  update_roll:             'Update roll',
  set_roll_cover:          'Set roll cover',
  set_roll_preset:         'Apply preset',
  get_film_info:           'Look up film info',
  list_film_items:         'List film stock',
  update_inventory_item:   'Update inventory item',
  record_film_purchase:    'Record purchase',
  search_equipment:        'Search equipment',
  add_equipment:           'Add equipment',
  update_equipment:        'Update equipment',
  list_tags:               'List tags',
  create_tag:              'Create tag',
  attach_tags:             'Attach tags',
  detach_tags:             'Detach tags',
  get_shot_log:            'View shot log',
  update_shot_log:         'Update shot log',
  add_shot_log_entry:      'Add shot log entry',
  get_stats:               'Read statistics',
  analyze_shooting_patterns: 'Analyze shooting patterns',
  cost_analysis:           'Cost analysis',
  equipment_usage_stats:   'Equipment usage stats',
  get_render_params:       'View render params',
  suggest_render_params:   'Suggest render params',
  batch_apply_preset:      'Batch apply preset',
};

function toolLabel(name: string): string {
  const map = getLanguage() === 'en' ? TOOL_LABELS_EN : TOOL_LABELS_ZH;
  return map[name] || name;
}

const FIELD_LABELS: Record<string, string> = { photo_id: '照片', photo_ids: '照片', roll_id: '胶卷', title: '标题', rating: '评分', favorite: '收藏', tags: '标签', location: '地点', preset_name: '预设', params: '参数', updates: '修改内容', count: '数量' };
const ACTIONS: Record<string, string> = { update_photo_metadata: '更新照片信息', batch_update_photos: '批量更新照片', set_photo_rating: '设置照片评分', toggle_photo_favorite: '更改收藏状态', delete_photo: '删除照片', update_roll: '更新胶卷信息', set_roll_cover: '更换胶卷封面', set_roll_preset: '应用预设', batch_apply_preset: '批量应用预设', create_tag: '创建标签', attach_tags: '添加标签', detach_tags: '移除标签' };
function summaryLines(name: string, args: any = {}) {
  const en = getLanguage() === 'en';
  const ids = args.photo_ids || (args.photo_id != null ? [args.photo_id] : []);
  const fields = Object.entries(args).filter(([key, value]) => value != null && !['photo_id', 'roll_id'].includes(key));
  const count = args.count ?? (ids.length || args.updates?.length);
  const changes = fields.map(([key, value]) => `${en ? (FIELD_LABELS[key] || key) : `${FIELD_LABELS[key] || key}：`}${Array.isArray(value) ? (en ? `${value.length} items` : `${value.length} 项`) : value && typeof value === 'object' ? (en ? `${Object.keys(value).length} changes` : `${Object.keys(value).length} 项修改`) : String(value)}`).join(en ? '; ' : '；');
  return [
    `${en ? 'Object' : '对象'}: ${ids.length ? (en ? `${ids.length} photos` : `${ids.length} 张照片`) : args.roll_id != null ? (en ? `Roll #${args.roll_id}` : `胶卷 #${args.roll_id}`) : args.equipment_id ? (en ? `Equipment #${args.equipment_id}` : `器材 #${args.equipment_id}`) : (en ? 'Related data' : '相关数据')}`,
    `${en ? 'Action' : '动作'}: ${en ? toolLabel(name) : (ACTIONS[name] || toolLabel(name))}`,
    ...(count != null ? [`${en ? 'Count' : '数量'}: ${count}`] : []),
    ...(changes ? [`${en ? 'Changes' : '变化'}: ${changes}`] : []),
  ];
}

// ─── Message bubble ───
function Bubble({ msg, onConfirm }: any) {
  const theme = useTheme();
  const t = useT();
  const isUser = msg.role === 'user';
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [rawArgsExpanded, setRawArgsExpanded] = useState<Record<string, boolean>>({});

  const toolCalls = (!isUser && msg.toolCalls) ? msg.toolCalls : [];
  const shouldCollapse = toolCalls.length > TOOL_COLLAPSE_THRESHOLD;
  const visibleTools = shouldCollapse && !toolsExpanded
    ? toolCalls.filter((tc: any, index: number) => index < TOOL_COLLAPSE_THRESHOLD || tc.status === 'waiting') : toolCalls;
  const hiddenCount = toolCalls.length - TOOL_COLLAPSE_THRESHOLD;

  const mdStyles = useMemo(() => ({
    body: { color: theme.colors.onSurface, fontSize: 14, lineHeight: 20 },
    paragraph: { marginTop: 2, marginBottom: 2 },
    heading1: { fontSize: 18, fontWeight: '700' as const, marginTop: 6, marginBottom: 3 },
    heading2: { fontSize: 16, fontWeight: '600' as const, marginTop: 5, marginBottom: 3 },
    heading3: { fontSize: 15, fontWeight: '600' as const, marginTop: 4, marginBottom: 2 },
    code_inline: {
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 12.5,
      backgroundColor: theme.dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)',
      paddingHorizontal: 4,
      paddingVertical: 1,
      borderRadius: 3,
    },
    fence: {
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 12.5,
      backgroundColor: theme.dark ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.05)',
      padding: 8,
      borderRadius: 8,
      marginVertical: 4,
    },
    code_block: {
      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
      fontSize: 12.5,
      backgroundColor: theme.dark ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.05)',
      padding: 8,
      borderRadius: 8,
      marginVertical: 4,
    },
    blockquote: {
      borderLeftWidth: 3,
      borderLeftColor: theme.dark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)',
      paddingLeft: 8,
      marginVertical: 4,
      opacity: 0.85,
    },
    table: { borderColor: theme.dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' },
    th: {
      fontWeight: '600' as const,
      padding: 4,
      backgroundColor: theme.dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
    },
    td: { padding: 4 },
    link: { color: theme.colors.primary, textDecorationLine: 'underline' as const },
    bullet_list: { marginVertical: 2 },
    ordered_list: { marginVertical: 2 },
    list_item: { marginVertical: 1 },
    hr: {
      marginVertical: 6,
      backgroundColor: theme.dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)',
    },
    strong: { fontWeight: '600' as const },
  }), [theme]);

  return (
    <View style={[styles.bubbleRow, isUser ? styles.bubbleRowUser : styles.bubbleRowAsst]}>
      <View style={[
        styles.bubble,
        isUser
          ? [styles.bubbleUser, { backgroundColor: theme.colors.primary }]
          : [styles.bubbleAsst, { backgroundColor: theme.colors.surfaceVariant }],
      ]}>
        {/* Tool calls (collapsible) */}
        {visibleTools.map((tc: any) => (
          <View key={tc.id}>
            <Chip compact icon={tc.status === 'running' ? 'loading' : tc.status === 'done' ? 'check-circle' : 'alert-circle'} style={{ marginBottom: 4, alignSelf: 'flex-start' }}>
              {toolLabel(tc.name)}
            </Chip>
            {tc.status === 'waiting' && (
              <View>
                {summaryLines(tc.name, tc.args).map((line, index) => <Text key={index}>{line}</Text>)}
                <Text>{t('ai.confirmWrite')}</Text>
                <TouchableOpacity onPress={() => setRawArgsExpanded(prev => ({ ...prev, [tc.id]: !prev[tc.id] }))}>
                  <Text style={{ color: theme.colors.primary, marginTop: 4 }}>{rawArgsExpanded[tc.id] ? (getLanguage() === 'en' ? 'Hide raw arguments' : '收起原始参数') : (getLanguage() === 'en' ? 'Show raw arguments' : '查看原始参数')}</Text>
                </TouchableOpacity>
                {rawArgsExpanded[tc.id] && <Text selectable>{JSON.stringify(tc.args, null, 2)}</Text>}
                {tc.error ? <Text style={{ color: theme.colors.error }}>{tc.error}</Text> : null}
                <View style={{ flexDirection: 'row' }}>
                  <Button onPress={() => onConfirm(msg.id, tc, 'confirmed')}>{t('ai.allowWrite')}</Button>
                  <Button onPress={() => onConfirm(msg.id, tc, 'rejected')}>{t('ai.rejectWrite')}</Button>
                </View>
              </View>
            )}
          </View>
        ))}
        {shouldCollapse && (
          <TouchableOpacity onPress={() => setToolsExpanded(v => !v)} style={{ marginBottom: 4 }}>
            <Text style={{ fontSize: 12, color: theme.colors.primary }}>
              {toolsExpanded ? t('ai.collapse') : t('ai.moreTools', { count: hiddenCount })}
            </Text>
          </TouchableOpacity>
        )}

        {/* Error */}
        {msg.error && (
          <Text style={{ color: theme.colors.error, fontSize: 12, marginBottom: 4 }}>{msg.error}</Text>
        )}

        {/* Text */}
        {(msg.content || msg.isStreaming) && (
          isUser ? (
            <Text style={{ color: theme.colors.onPrimary, fontSize: 14, lineHeight: 20 }}>
              {msg.content}
              {msg.isStreaming && !msg.content && <ActivityIndicator size="small" />}
            </Text>
          ) : (
            <View>
              {msg.content ? (
                <Markdown style={mdStyles}>{msg.content}</Markdown>
              ) : null}
              {msg.isStreaming && !msg.content && <ActivityIndicator size="small" />}
            </View>
          )
        )}
      </View>
    </View>
  );
}

// ─── Main component ───
/**
 * AI Chat bottom sheet
 * 
 * @param {Object}   props
 * @param {boolean}  props.visible
 * @param {Function} props.onClose
 * @param {Object}   [props.context]   — { route, entityType, entityId }
 */
export default function AIChatSheet({ visible, onClose, context }: any) {
  const theme = useTheme();
  const t = useT();
  const { baseUrl } = useContext(ApiContext);
  const insets = useSafeAreaInsets();
  const flatRef = useRef<any>(null);
  const active = useRef<{ controller: AbortController; messageId: string; confirmations: Set<string> } | null>(null);
  const nextId = useRef(0);

  const [messages, setMessages] = useState<any[]>([]);
  const [conversationId, setConversationId] = useState<any>(null);
  const [inputText, setInputText] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  // The Android Dialog can resize itself, or draw edge-to-edge behind the IME.
  // Its measured height includes any system resize, so only pad the actual overlap.
  const [modalHeight, setModalHeight] = useState(0);
  const [ime, setIme] = useState<KeyboardMetrics>();
  const restingHeight = useRef(0);
  useEffect(() => {
    if (Platform.OS !== 'android' || !visible) {
      setIme(undefined);
      restingHeight.current = 0;
      return;
    }
    setIme(Keyboard.metrics());
    const show = Keyboard.addListener('keyboardDidShow', e => setIme(e.endCoordinates));
    const hide = Keyboard.addListener('keyboardDidHide', () => setIme(undefined));
    return () => { show.remove(); hide.remove(); };
  }, [visible]);
  const keyboardTop = ime && Math.min(ime.screenY, (restingHeight.current || modalHeight) - ime.height - insets.bottom);
  const overlap = keyboardTop == null ? 0 : Math.max(0, modalHeight - keyboardTop);

  // ─── Helpers ───

  const upsertMessage = useCallback((id: any, updater: any) => {
    setMessages(prev => {
      const idx = prev.findIndex(m => m.id === id);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = updater(next[idx]);
      return next;
    });
  }, []);

  const upsertToolCall = useCallback((msgId: any, toolCallId: any, updater: any) => {
    setMessages(prev => {
      const idx = prev.findIndex(m => m.id === msgId);
      if (idx === -1) return prev;
      const msg = prev[idx];
      const tcIdx = msg.toolCalls.findIndex((tc: any) => tc.id === toolCallId);
      const newToolCalls = [...msg.toolCalls];
      if (tcIdx === -1) newToolCalls.push(updater(null));
      else newToolCalls[tcIdx] = updater(newToolCalls[tcIdx]);
      const next = [...prev];
      next[idx] = { ...msg, toolCalls: newToolCalls };
      return next;
    });
  }, []);

  const finishRequest = useCallback((request: NonNullable<typeof active.current>, error?: string) => {
    if (active.current !== request) return;
    active.current = null;
    setIsLoading(false);
    upsertMessage(request.messageId, (msg: any) => ({
      ...msg, isStreaming: false, error,
      toolCalls: msg.toolCalls.map((tool: any) => tool.status === 'running' || tool.status === 'waiting'
        ? { ...tool, status: 'error' } : tool),
    }));
  }, [upsertMessage]);

  const stopRequest = useCallback(() => {
    const request = active.current;
    if (!request) return;
    finishRequest(request, t('ai.interrupted'));
    request.controller.abort();
  }, [finishRequest, t]);

  const close = useCallback(() => { stopRequest(); onClose(); }, [onClose, stopRequest]);
  useEffect(() => { if (!visible) stopRequest(); }, [visible, stopRequest]);
  useEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.controller.abort();
  }, []);

  // ─── Send ───

  const handleSend = useCallback(async () => {
    const text = inputText.trim();
    if (!text || active.current || !visible) return;
    setInputText('');

    const id = ++nextId.current;
    const userMsgId = `u-${id}`;
    const asstMsgId = `a-${id}`;
    const request = { controller: new AbortController(), messageId: asstMsgId, confirmations: new Set<string>() };
    active.current = request;

    setMessages(prev => [
      ...prev,
      { id: userMsgId, role: 'user', content: text, toolCalls: [], isStreaming: false },
      { id: asstMsgId, role: 'assistant', content: '', toolCalls: [], isStreaming: true },
    ]);
    setIsLoading(true);

    try {
      await sendChatMessage(
        baseUrl,
        { message: text, conversationId, context },
        (event) => {
          if (active.current !== request) return;
          switch (event.type) {
            case 'conversation_id':
              if (event.id) setConversationId(event.id);
              break;
            case 'tool_call':
              upsertToolCall(asstMsgId, event.tool_call_id, () => ({
                id: event.tool_call_id, name: event.tool_name, status: 'running', result: null as any,
              }));
              break;
            case 'write_confirmation':
              upsertToolCall(asstMsgId, event.tool_call_id, (tc: any) => ({
                ...(tc || { id: event.tool_call_id, name: event.tool_name }),
                status: 'waiting', confirmationId: event.confirmation_id, args: event.args,
              }));
              break;
            case 'tool_result':
              upsertToolCall(asstMsgId, event.tool_call_id, (tc: any) => ({
                ...(tc || { id: event.tool_call_id, name: event.tool_name }),
                status: event.error || event.status === 'rejected' ? 'error' : 'done',
              }));
              break;
            case 'text_delta':
              upsertMessage(asstMsgId, (msg: any) => ({ ...msg, content: msg.content + (event.delta || '') }));
              break;
            case 'done':
              finishRequest(request);
              break;
            case 'error':
              finishRequest(request, String(event.message || t('ai.unknownError')));
              break;
          }
        },
        request.controller,
      );
      finishRequest(request);
    } catch (err) {
      finishRequest(request, (err as Error)?.message || t('ai.requestFailed'));
    }
  }, [inputText, visible, baseUrl, conversationId, context, finishRequest, upsertMessage, upsertToolCall, t]);

  const handleConfirm = useCallback(async (msgId: string, tc: any, decision: 'confirmed' | 'rejected') => {
    const request = active.current;
    if (!request || request.messageId !== msgId || request.confirmations.has(tc.confirmationId)) return;
    request.confirmations.add(tc.confirmationId);
    upsertToolCall(msgId, tc.id, (old: any) => ({ ...old, status: 'running', error: undefined }));
    try {
      await confirmAIAction(baseUrl, tc.confirmationId, decision);
    } catch (err) {
      request.confirmations.delete(tc.confirmationId);
      if (active.current === request) upsertToolCall(msgId, tc.id, (old: any) =>
        old?.status === 'running' ? { ...old, status: 'waiting', error: (err as Error).message } : old);
    }
  }, [baseUrl, upsertToolCall]);

  const handleNewChat = useCallback(() => {
    stopRequest();
    setMessages([]);
    setInputText('');
    setConversationId(null);
  }, [stopRequest]);

  return (
    <Modal transparent visible={visible} animationType="slide" onRequestClose={close}
      statusBarTranslucent={Platform.OS === 'android'} navigationBarTranslucent={Platform.OS === 'android'}>
      <KeyboardAvoidingView style={[styles.modal, Platform.OS === 'android' && { paddingBottom: overlap }]}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined} onLayout={event => {
          const height = event.nativeEvent.layout.height;
          setModalHeight(height);
          if (!Keyboard.isVisible()) restingHeight.current = Math.max(restingHeight.current, height);
        }}>
        <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel={t('common.close')} onPress={close} />
        <View style={[styles.sheet, { backgroundColor: theme.colors.surface, paddingBottom: ime ? 0 : insets.bottom }]}>
        {/* Header */}
        <View style={[styles.header, { borderBottomColor: theme.colors.outline + '30' }]}>
          <Text style={{ fontWeight: '600' as const, color: theme.colors.primary, flex: 1 }}>{t('ai.assistant')}</Text>
          <IconButton icon="refresh" size={18} onPress={handleNewChat} />
          <IconButton icon="close" accessibilityLabel={t('common.close')} size={18} onPress={close} />
        </View>

        {/* Messages */}
        <FlatList
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          ref={flatRef}
          data={messages}
          keyExtractor={m => m.id}
          renderItem={({ item }) => <Bubble msg={item} onConfirm={handleConfirm} />}
          onContentSizeChange={() => flatRef.current?.scrollToEnd({ animated: true })}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Text style={{ color: theme.colors.onSurfaceVariant, textAlign: 'center', lineHeight: 22 }}>
                {t('ai.greeting')}
              </Text>
            </View>
          }
          contentContainerStyle={{ padding: 12, flexGrow: 1 }}
        />

        {/* Input */}
          <View style={[styles.inputRow, { borderTopColor: theme.colors.outline + '30', backgroundColor: theme.colors.surface }]}>
            <TextInput
              value={inputText}
              onChangeText={setInputText}
              placeholder={t('ai.inputPlaceholder')}
              placeholderTextColor={theme.colors.onSurfaceVariant}
              style={[styles.textInput, { color: theme.colors.onSurface }]}
              multiline
              onSubmitEditing={handleSend}
              returnKeyType="send"
              blurOnSubmit
              editable={!isLoading}
            />
            <TouchableOpacity
              accessibilityRole="button" accessibilityLabel={t('ai.send')}
              onPress={handleSend}
              disabled={!inputText.trim() || isLoading}
              style={[styles.sendBtn, { backgroundColor: theme.colors.primary, opacity: (!inputText.trim() || isLoading) ? 0.4 : 1 }]}
            >
              <Text style={{ color: theme.colors.onPrimary, fontSize: 16 }}>↑</Text>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modal: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.42)' },
  sheet: { height: '80%', borderTopLeftRadius: 16, borderTopRightRadius: 16, overflow: 'hidden' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  empty: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 32,
  },
  bubbleRow: {
    marginBottom: 10,
    flexDirection: 'row',
  },
  bubbleRowUser: { justifyContent: 'flex-end' },
  bubbleRowAsst: { justifyContent: 'flex-start' },
  bubble: {
    maxWidth: '85%',
    padding: 10,
    borderRadius: 16,
  },
  bubbleUser: { borderBottomRightRadius: 4 },
  bubbleAsst: { borderBottomLeftRadius: 4 },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    padding: 12,
    gap: 8,
    borderTopWidth: 1,
  },
  textInput: {
    flex: 1,
    fontSize: 14,
    maxHeight: 100,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 20,
    backgroundColor: 'transparent',
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    justifyContent: 'center',
    alignItems: 'center',
  },
});
