import React, { useEffect, useMemo, useState } from 'react';
import { View, Pressable } from 'react-native';
import { DatePickerModal, en, zh, registerTranslation } from 'react-native-paper-dates';
import { TextInput } from 'react-native-paper';
import { toISODateString } from '../utils/date';

registerTranslation('en', en);
registerTranslation('zh', zh);

export interface DatePickerFieldProps {
  label?: string;
  value?: Date | null;
  onChange?: (date: Date) => void;
  disabled?: boolean;
  locale?: 'en' | 'zh';
}

export default function DatePickerField({ label, value, onChange, disabled, locale = 'en' }: DatePickerFieldProps) {
  const initialDate = useMemo(
    () => (value instanceof Date && !isNaN(value.getTime()) ? value : new Date()),
    [value]
  );
  const [internal, setInternal] = useState<Date>(initialDate);
  const [open, setOpen] = useState<boolean>(false);

  useEffect(() => {
    if (value instanceof Date && !isNaN(value.getTime())) {
      const t1 = internal instanceof Date ? internal.getTime() : 0;
      const t2 = value.getTime();
      if (t1 !== t2) setInternal(value);
    }
  }, [value]);

  return (
    <View style={{ flex: 1 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityValue={{ text: toISODateString(internal) }}
        onPress={() => setOpen(true)} disabled={!!disabled}>
        <TextInput
          mode="outlined"
          label={label}
          value={internal instanceof Date ? toISODateString(internal) : ''}
          editable={false}
          right={<TextInput.Icon icon="calendar" onPress={() => { if (!disabled) setOpen(true); }} />}
        />
      </Pressable>
      <DatePickerModal
        locale={locale}
        mode="single"
        visible={open}
        date={internal}
        onDismiss={() => setOpen(false)}
        onConfirm={(params: any) => {
          setOpen(false);
          if (params.date) {
            setInternal(params.date);
            if (onChange) onChange(params.date);
          }
        }}
      />
    </View>
  );
}
