import React, { useCallback, useEffect, useState, useRef } from 'react';
import { BackHandler, Alert } from 'react-native';
import { api } from '../services/api';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { FilmItem } from '../types';
import type { RootStackParamList } from '../types/navigation';
import SelectRollStep, { FixedLensInfo } from './shotlog/SelectRollStep';
import ParamsStep, { ShotParams } from './shotlog/ParamsStep';
import LocationStep, { LocationDraft } from './shotlog/LocationStep';

type ShotLogStep = 'roll' | 'params' | 'location';

const ShotLogScreen: React.FC = () => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const [step, setStep] = useState<ShotLogStep>('roll');
  const [roll, setRoll] = useState<FilmItem | null>(null);
  const [filmName, setFilmName] = useState<string | undefined>(undefined);
  const [filmIso, setFilmIso] = useState<string | undefined>(undefined);
  const [fixedLensInfo, setFixedLensInfo] = useState<FixedLensInfo | undefined>(undefined);
  const [locationDraft, setLocationDraft] = useState<LocationDraft>({ country: '', city: '', detailLocation: '', latitude: '', longitude: '' });
  const quickId = useRef(`${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const [saving, setSaving] = useState(false);
  const [paramsVersion, setParamsVersion] = useState(0);
  const [params, setParams] = useState<ShotParams | null>(null);

  const goBackStep = useCallback(() => {
    setStep(prev => (prev === 'location' ? 'params' : 'roll'));
  }, []);

  // Android hardware back: previous step when not on step 1, exit on step 1
  useFocusEffect(
    useCallback(() => {
      const onBackPress = () => {
        if (step !== 'roll') {
          goBackStep();
          return true;
        }
        return false;
      };
      const subscription = BackHandler.addEventListener('hardwareBackPress', onBackPress);
      return () => subscription.remove();
    }, [step, goBackStep])
  );

  // Swipe-back gesture: intercept beforeRemove and go to previous step instead
  useEffect(() => {
    return navigation.addListener('beforeRemove', e => {
      if (step === 'roll') {
        return;
      }
      e.preventDefault();
      goBackStep();
    });
  }, [navigation, step, goBackStep]);

  const handleSelectRoll = (
    selectedRoll: FilmItem,
    selectedFilmName: string,
    selectedFilmIso: string | undefined,
    selectedFixedLensInfo: FixedLensInfo | undefined
  ) => {
    if (selectedRoll.id !== roll?.id) { setParams(null); setLocationDraft({ country: '', city: '', detailLocation: '', latitude: '', longitude: '' }); }
    setRoll(selectedRoll);
    setFilmName(selectedFilmName);
    setFilmIso(selectedFilmIso);
    setFixedLensInfo(selectedFixedLensInfo);
    setStep('params');
  };

  const handleParamsNext = (shotParams: ShotParams) => {
    setParams(shotParams);
    setStep('location');
  };

  const handleSaved = () => {
    setParams(current => current ? { ...current, count: 1 } : current);
    setStep('params');
  };

  const handleQuickSave = async (shotParams: ShotParams) => {
    if (!roll || saving) return;
    setSaving(true);
    try {
      const now = new Date();
      await api.appendShotLog(roll.id!, {
        _id: quickId.current,
        date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
        count: shotParams.count, lens: fixedLensInfo?.text || roll.lens || undefined,
        aperture: shotParams.aperture ?? undefined, shutter_speed: shotParams.shutterSpeed,
      });
      quickId.current = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setParams({ ...shotParams, count: 1 });
      setParamsVersion(value => value + 1);
      Alert.alert('Saved', 'Shot log saved.');
    } catch (error: any) { Alert.alert('Error', error.message || 'Failed to save shot log'); }
    finally { setSaving(false); }
  };

  if (step === 'params' && roll) {
    return (
      <ParamsStep
        key={`${roll.id}-${paramsVersion}`}
        roll={roll}
        filmName={filmName}
        filmIso={filmIso}
        fixedLensInfo={fixedLensInfo}
        onNext={handleParamsNext}
        onChange={setParams}
        initialParams={params}
        saving={saving}
        onQuickSave={handleQuickSave}
      />
    );
  }

  if (step === 'location' && roll && params) {
    return (
      <LocationStep
        roll={roll}
        filmName={filmName}
        filmIso={filmIso}
        fixedLensInfo={fixedLensInfo}
        params={params}
        onSaved={handleSaved}
        draft={locationDraft}
        onDraftChange={setLocationDraft}
      />
    );
  }

  return <SelectRollStep onSelect={handleSelectRoll} />;
};

export default ShotLogScreen;
