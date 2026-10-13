// Настройки бизнеса — единственное место, где владелец правит поля,
// заданные один раз при createBusiness, плюс числовые параметры
// бронирования (slot_step_min/buffer_min/cancel_window_hours), которые до
// сих пор были колонками без единого экрана.
import { useCallback, useState } from 'react';
import { View, Text, TextInput, StyleSheet, ScrollView, ActivityIndicator } from 'react-native';
import { Image } from 'expo-image';
import PressableScale from '@/components/PressableScale';
import { router, useLocalSearchParams, useFocusEffect } from 'expo-router';
import { ArrowLeft, Camera, MapPin, ChevronRight } from 'lucide-react-native';
import { hasLocation } from '@/utils/maps';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { getMyBusiness, updateBusiness, listBusinessPhotos } from '@/utils/supabase/business';
import { listCategories } from '@/utils/supabase/catalog';
import { t, categoryName } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useSafeTop } from '@/utils/useSafeTop';

export default function BusinessSettingsScreen() {
  const safeTop = useSafeTop(12, { modal: true });
  const { businessId } = useLocalSearchParams();
  const [categories, setCategories] = useState([]);
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [info, setInfo] = useState(null);
  const [photoUrl, setPhotoUrl] = useState(null);
  const [photoCount, setPhotoCount] = useState(0);
  const [located, setLocated] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      setLoading(true);
      Promise.all([getMyBusiness(businessId), listCategories(), listBusinessPhotos(businessId)])
        .then(([b, cats, photos]) => {
          if (cancelled) return;
          setCategories(cats);
          setPhotoUrl(photos[0]?.url ?? null);
          setPhotoCount(photos.length);
          setLocated(hasLocation(b));
          setForm({
            name: b.name,
            categoryId: b.category_id,
            city: b.city,
            district: b.district || '',
            address: b.address || '',
            phone: b.phone || '',
            description: b.description || '',
            slotStepMin: String(b.slot_step_min),
            bufferMin: String(b.buffer_min),
            cancelWindowHours: String(b.cancel_window_hours),
          });
        })
        .catch((e) => !cancelled && setError(friendlyError(e, t('common.20'))))
        .finally(() => !cancelled && setLoading(false));
      return () => {
        cancelled = true;
      };
    }, [businessId])
  );

  async function handleSave() {
    setError(null);
    setInfo(null);
    const name = form.name.trim();
    const city = form.city.trim();
    const slotStepMin = Number(form.slotStepMin);
    const bufferMin = Number(form.bufferMin);
    const cancelWindowHours = Number(form.cancelWindowHours);
    if (!name) return setError(t('business_settings_businessId.1'));
    if (!city) return setError(t('common.2'));
    if (!Number.isInteger(slotStepMin) || slotStepMin <= 0) return setError(t('business_settings_businessId.2'));
    if (!Number.isInteger(bufferMin) || bufferMin < 0) return setError(t('business_settings_businessId.3'));
    if (!Number.isInteger(cancelWindowHours) || cancelWindowHours < 0) return setError(t('business_settings_businessId.4'));

    setSaving(true);
    try {
      await updateBusiness(businessId, {
        name,
        category_id: form.categoryId,
        city,
        district: form.district.trim() || null,
        address: form.address.trim() || null,
        phone: form.phone.trim() || null,
        description: form.description.trim(),
        slot_step_min: slotStepMin,
        buffer_min: bufferMin,
        cancel_window_hours: cancelWindowHours,
      });
      setInfo(t('common.64'));
    } catch (e) {
      setError(friendlyError(e, t('common.65')));
    } finally {
      setSaving(false);
    }
  }

  if (loading || !form) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={COLORS.indigo} />
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: safeTop }]}>
        <PressableScale style={styles.backButton} onPress={() => router.back()}>
          <ArrowLeft size={17} color={COLORS.ink} />
        </PressableScale>
        <Text style={styles.title}>{t('common.66')}</Text>
      </View>

      <KeyboardAwareScrollView bottomOffset={24} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {/* Фото — отдельный экран-галерея (до 5, 0024); здесь только обложка. */}
        <PressableScale style={styles.photoBox} onPress={() => router.push(`/business-photos/${businessId}`)}>
          {photoUrl ? <Image source={{ uri: photoUrl }} style={styles.photoImg} contentFit="cover" /> : null}
          <View style={styles.photoOverlay}>
            <Camera size={20} color={COLORS.white} />
            <Text style={styles.photoOverlayText}>{t('business_settings_businessId.5')}{photoCount}/5)</Text>
          </View>
        </PressableScale>

        {/* Место на карте (0032) — отдельный экран с картой. */}
        <PressableScale style={styles.locationRow} onPress={() => router.push(`/business-location/${businessId}`)}>
          <MapPin size={20} color={located ? COLORS.indigo : COLORS.warning} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.locationTitle}>{t('map.addressOnMap')}</Text>
            <Text style={[styles.locationSub, !located && { color: COLORS.warning }]}>{located ? t('map.marked') : t('map.notMarked')}</Text>
          </View>
          <ChevronRight size={18} color={COLORS.subLight} />
        </PressableScale>

        <TextInput style={styles.input} placeholder={t('common.67')} placeholderTextColor={COLORS.sub} value={form.name} onChangeText={(v) => setForm((f) => ({ ...f, name: v }))} />

        <Text style={styles.label}>{t('common.5')}</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
          {categories.map((c) => (
            <PressableScale
              key={c.id}
              style={[styles.chip, form.categoryId === c.id && styles.chipActive]}
              onPress={() => setForm((f) => ({ ...f, categoryId: c.id }))}
            >
              <Text style={[styles.chipText, form.categoryId === c.id && styles.chipTextActive]}>{categoryName(c)}</Text>
            </PressableScale>
          ))}
        </ScrollView>

        <TextInput style={styles.input} placeholder={t('common.6')} placeholderTextColor={COLORS.sub} value={form.city} onChangeText={(v) => setForm((f) => ({ ...f, city: v }))} />
        <TextInput style={styles.input} placeholder={t('common.7')} placeholderTextColor={COLORS.sub} value={form.district} onChangeText={(v) => setForm((f) => ({ ...f, district: v }))} />
        <TextInput style={styles.input} placeholder={t('common.8')} placeholderTextColor={COLORS.sub} value={form.address} onChangeText={(v) => setForm((f) => ({ ...f, address: v }))} />
        <TextInput
          style={styles.input}
          placeholder={t('business_settings_businessId.6')}
          placeholderTextColor={COLORS.sub}
          keyboardType="phone-pad"
          value={form.phone}
          onChangeText={(v) => setForm((f) => ({ ...f, phone: v }))}
        />
        <TextInput
          style={[styles.input, styles.textarea]}
          placeholder={t('business_settings_businessId.7')}
          placeholderTextColor={COLORS.sub}
          multiline
          value={form.description}
          onChangeText={(v) => setForm((f) => ({ ...f, description: v }))}
        />
        <Text style={styles.hint}>{t('business_settings_businessId.8')}{form.description.trim().length}/30)
        </Text>

        <Text style={styles.sectionTitle}>{t('business_settings_businessId.9')}</Text>
        <View style={styles.row3}>
          <View style={{ flex: 1 }}>
            <Text style={styles.label}>{t('business_settings_businessId.10')}</Text>
            <TextInput style={styles.input} keyboardType="number-pad" value={form.slotStepMin} onChangeText={(v) => setForm((f) => ({ ...f, slotStepMin: v }))} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.label}>{t('business_settings_businessId.11')}</Text>
            <TextInput style={styles.input} keyboardType="number-pad" value={form.bufferMin} onChangeText={(v) => setForm((f) => ({ ...f, bufferMin: v }))} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.label}>{t('business_settings_businessId.12')}</Text>
            <TextInput style={styles.input} keyboardType="number-pad" value={form.cancelWindowHours} onChangeText={(v) => setForm((f) => ({ ...f, cancelWindowHours: v }))} />
          </View>
        </View>

        {error && <Text style={styles.error}>{error}</Text>}
        {info && <Text style={styles.info}>{info}</Text>}

        <PressableScale style={styles.saveButton} onPress={handleSave} disabled={saving}>
          {saving ? <ActivityIndicator color={COLORS.white} /> : <Text style={styles.saveButtonText}>{t('common.68')}</Text>}
        </PressableScale>
      </KeyboardAwareScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.white },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.white },
  header: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.md },
  backButton: { width: 38, height: 38, borderRadius: RADIUS.sm, backgroundColor: COLORS.surface, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, fontFamily: FONT.extrabold, fontSize: 20, color: COLORS.ink, letterSpacing: -0.4 },
  content: { padding: SPACING.xl, paddingTop: SPACING.sm, gap: SPACING.md },
  // Пропорции как у обложки в каталоге и на странице салона (~16:10): раньше
  // рамка была 150 по высоте на всю ширину (~2.3:1) и срезала фото сверху и
  // снизу сильнее, чем его видят клиенты.
  photoBox: { width: '100%', aspectRatio: 16 / 10, borderRadius: RADIUS.xl, backgroundColor: COLORS.surface, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  // Явные размеры вместо absoluteFillObject: expo-image ничего не рисует,
  // когда размер задан только парой left/right + top/bottom без width/height.
  // photoBox задаёт размер сам, поэтому 100% — тот же результат, но рабочий.
  photoImg: { width: '100%', height: '100%' },
  photoOverlay: { alignItems: 'center', justifyContent: 'center', gap: 4, backgroundColor: 'rgba(11,17,32,.35)', position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  locationRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, minHeight: 56, padding: SPACING.md, borderRadius: RADIUS.md, backgroundColor: COLORS.surfaceAlt },
  locationTitle: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.ink },
  locationSub: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginTop: 2 },
  photoOverlayText: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.sm, color: COLORS.white },
  input: { borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, padding: SPACING.md, fontFamily: FONT.regular, fontSize: TEXT_SIZE.md, color: COLORS.text },
  textarea: { minHeight: 80, textAlignVertical: 'top' },
  hint: { fontFamily: FONT.regular, fontSize: TEXT_SIZE.xs, color: COLORS.sub, marginTop: -SPACING.sm },
  label: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginBottom: SPACING.sm },
  chipRow: { gap: SPACING.sm, paddingBottom: SPACING.sm },
  chip: { paddingVertical: SPACING.sm, paddingHorizontal: SPACING.md, borderRadius: RADIUS.pill, borderWidth: 1, borderColor: COLORS.border },
  chipActive: { backgroundColor: COLORS.indigo50, borderColor: COLORS.indigo },
  chipText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub },
  chipTextActive: { color: COLORS.indigo },
  sectionTitle: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.ink, marginTop: SPACING.md },
  row3: { flexDirection: 'row', gap: SPACING.sm },
  error: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.danger },
  info: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.success },
  saveButton: { height: 50, borderRadius: RADIUS.md, backgroundColor: COLORS.indigo, alignItems: 'center', justifyContent: 'center', marginTop: SPACING.sm },
  saveButtonText: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.md, color: COLORS.white },
});
