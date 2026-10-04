// Команда — реальные мастера. Переключатель "выходной" пишет/удаляет
// строку master_exceptions(type='day_off') на сегодня — реальные данные,
// не визуальная имитация. Полное редактирование (расписание, будущие
// выходные, активность) — на экране master/[masterId].
import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, StyleSheet, ActivityIndicator, Alert } from 'react-native';
import { Image } from 'expo-image';
import PressableScale from '@/components/PressableScale';
import { router, useFocusEffect } from 'expo-router';
import { Plus } from 'lucide-react-native';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { useAuthStore } from '@/utils/auth/store';
import { tintFor } from '@/utils/tint';
import { listAllMasters, createMaster, setMasterDayOff, isMasterOffOn, getMyBusiness } from '@/utils/supabase/business';
import { grantStaffAccess, revokeStaffAccess, resetPassword } from '@/utils/supabase/admin';
import CredentialsCard from '@/components/CredentialsCard';
import { bakuToday } from '@/components/DateTimeGrid';
import { t } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { useSafeTop } from '@/utils/useSafeTop';

export default function BusinessTeam() {
  const safeTop = useSafeTop(12);
  const businessId = useAuthStore((s) => s.businessId);
  const [masters, setMasters] = useState([]);
  const [offToday, setOffToday] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [addingName, setAddingName] = useState(null); // null = форма закрыта
  const [saving, setSaving] = useState(false);
  const [grantFor, setGrantFor] = useState(null); // id мастера, которому вводим email
  const [grantEmail, setGrantEmail] = useState('');
  const [accessBusy, setAccessBusy] = useState(null);
  const [creds, setCreds] = useState(null); // { masterId, email, password } — показать один раз
  const [businessName, setBusinessName] = useState(null);
  const loadedOnce = useRef(false);

  useEffect(() => {
    if (businessId) getMyBusiness(businessId).then((b) => setBusinessName(b.name)).catch(() => {});
  }, [businessId]);

  const load = useCallback(() => {
    if (!businessId) {
      setLoading(false);
      return;
    }
    if (!loadedOnce.current) setLoading(true);
    setError(null);
    listAllMasters(businessId)
      .then(async (list) => {
        setMasters(list);
        const today = bakuToday();
        const flags = await Promise.all(list.map((m) => isMasterOffOn(m.id, today)));
        const map = {};
        list.forEach((m, i) => {
          map[m.id] = flags[i];
        });
        setOffToday(map);
        loadedOnce.current = true;
      })
      .catch((e) => setError(friendlyError(e, t('common.20'))))
      .finally(() => setLoading(false));
  }, [businessId]);

  // Отдельно от useFocusEffect: с lazy:false вкладка монтируется сразу
  // после входа, но useFocusEffect не срабатывает, пока пользователь
  // реально не переключится на неё.
  useEffect(() => load(), [load]);

  useFocusEffect(load);

  async function toggle(masterId) {
    setTogglingId(masterId);
    const nextOff = !offToday[masterId];
    try {
      await setMasterDayOff(masterId, bakuToday(), nextOff);
      setOffToday((s) => ({ ...s, [masterId]: nextOff }));
    } catch (e) {
      setError(friendlyError(e, t('business_tabs_team.1')));
    } finally {
      setTogglingId(null);
    }
  }

  async function grantAccess(m) {
    const email = grantEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      Alert.alert(t('business_tabs_team.2'), t('business_tabs_team.3'));
      return;
    }
    setAccessBusy(m.id);
    try {
      const res = await grantStaffAccess({ businessId, masterId: m.id, email });
      setCreds({ masterId: m.id, ...res });
      setGrantFor(null);
      load();
    } catch (e) {
      Alert.alert(t('business_tabs_team.4'), e.message);
    } finally {
      setAccessBusy(null);
    }
  }

  function resetAccess(m) {
    Alert.alert(t('business_tabs_team.5'), t('business_tabs_team.6', { name: m.name }), [
      { text: t('common.23'), style: 'cancel' },
      {
        text: t('common.34'),
        style: 'destructive',
        onPress: async () => {
          setAccessBusy(m.id);
          try {
            const res = await resetPassword(m.user_id);
            setCreds({ masterId: m.id, ...res });
          } catch (e) {
            Alert.alert(t('business_tabs_team.7'), e.message);
          } finally {
            setAccessBusy(null);
          }
        },
      },
    ]);
  }

  function revokeAccess(m) {
    Alert.alert(t('business_tabs_team.8'), t('business_tabs_team.9', { name: m.name }), [
      { text: t('common.23'), style: 'cancel' },
      {
        text: t('business_tabs_team.10'),
        style: 'destructive',
        onPress: async () => {
          setAccessBusy(m.id);
          try {
            await revokeStaffAccess(m.id);
            if (creds?.masterId === m.id) setCreds(null);
            load();
          } catch (e) {
            Alert.alert(t('business_tabs_team.11'), e.message);
          } finally {
            setAccessBusy(null);
          }
        },
      },
    ]);
  }

  async function handleAddMaster() {
    const name = addingName.trim();
    if (!name) return;
    setSaving(true);
    try {
      await createMaster({ businessId, name });
      setAddingName(null);
      load();
    } catch (e) {
      setError(friendlyError(e, t('business_tabs_team.12')));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={COLORS.indigo} />
      </View>
    );
  }
  if (!businessId) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorText}>{t('common.25')}</Text>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: safeTop }]}>
        <Text style={styles.title}>{t('common.35')}</Text>
        <PressableScale style={styles.addButton} onPress={() => setAddingName((v) => (v === null ? '' : null))}>
          <Plus size={18} color={COLORS.white} />
        </PressableScale>
      </View>

      {error && <Text style={styles.errorText}>{error}</Text>}

      <KeyboardAwareScrollView bottomOffset={24} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.list}>
        {addingName !== null && (
          <View style={styles.addForm}>
            <TextInput
              style={styles.addInput}
              placeholder={t('business_tabs_team.13')}
              placeholderTextColor={COLORS.sub}
              value={addingName}
              onChangeText={setAddingName}
              autoFocus
            />
            <PressableScale style={styles.addSaveButton} onPress={handleAddMaster} disabled={saving}>
              {saving ? <ActivityIndicator color={COLORS.white} /> : <Text style={styles.addSaveText}>{t('business_tabs_team.14')}</Text>}
            </PressableScale>
          </View>
        )}

        {masters.length === 0 ? (
          <Text style={styles.emptyText}>{t('common.28')}</Text>
        ) : (
          masters.map((m) => {
            const isOn = !offToday[m.id];
            return (
              <View key={m.id} style={{ gap: SPACING.md }}>
              <PressableScale style={styles.card} onPress={() => router.push(`/master/${m.id}`)}>
                <View style={styles.cardTop}>
                  <View style={[styles.avatar, { backgroundColor: tintFor(m.id)[0] }]}>
                    {m.photo_url && <Image source={{ uri: m.photo_url }} style={{ width: '100%', height: '100%' }} contentFit="cover" />}
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.name, !m.active && styles.nameOff]}>{m.name}</Text>
                    <Text style={styles.sub}>
                      {!m.active ? t('business_tabs_team.15') : isOn ? t('business_tabs_team.16') : t('business_tabs_team.17')}
                    </Text>
                  </View>
                  <PressableScale
                    disabled={togglingId === m.id}
                    style={[styles.switchTrack, { backgroundColor: isOn ? COLORS.indigo : '#E2E5EC', justifyContent: isOn ? 'flex-end' : 'flex-start' }]}
                    onPress={(e) => {
                      e.stopPropagation();
                      toggle(m.id);
                    }}
                  >
                    {togglingId === m.id ? <ActivityIndicator size="small" color={COLORS.white} /> : <View style={styles.switchKnob} />}
                  </PressableScale>
                </View>

                {/* Доступ мастера в приложение: свой логин, видит только своё расписание. */}
                <View style={styles.access}>
                  {m.user_id ? (
                    <>
                      <Text style={styles.accessOn}>{t('business_tabs_team.18')}</Text>
                      <View style={styles.accessActions}>
                        <PressableScale style={styles.accessBtn} disabled={accessBusy === m.id} onPress={() => resetAccess(m)}>
                          <Text style={styles.accessBtnText}>{t('business_tabs_team.19')}</Text>
                        </PressableScale>
                        <PressableScale style={styles.accessBtn} disabled={accessBusy === m.id} onPress={() => revokeAccess(m)}>
                          <Text style={[styles.accessBtnText, { color: COLORS.danger }]}>{t('business_tabs_team.20')}</Text>
                        </PressableScale>
                      </View>
                    </>
                  ) : grantFor === m.id ? (
                    <View style={styles.addForm}>
                      <TextInput
                        style={styles.addInput}
                        placeholder={t('business_tabs_team.21')}
                        placeholderTextColor={COLORS.sub}
                        autoCapitalize="none"
                        keyboardType="email-address"
                        value={grantEmail}
                        onChangeText={setGrantEmail}
                        autoFocus
                      />
                      <PressableScale style={styles.addSaveButton} onPress={() => grantAccess(m)} disabled={accessBusy === m.id}>
                        {accessBusy === m.id ? <ActivityIndicator color={COLORS.white} /> : <Text style={styles.addSaveText}>{t('business_tabs_team.22')}</Text>}
                      </PressableScale>
                    </View>
                  ) : (
                    <PressableScale
                      style={styles.accessBtn}
                      onPress={() => {
                        setGrantFor(m.id);
                        setGrantEmail('');
                      }}
                    >
                      <Text style={styles.accessBtnText}>{t('business_tabs_team.23')}</Text>
                    </PressableScale>
                  )}
                </View>
              </PressableScale>
              {creds?.masterId === m.id && (
                <CredentialsCard title={t('business_tabs_team.24', { name: m.name })} name={m.name} email={creds.email} password={creds.password} businessName={businessName} />
              )}
              </View>
            );
          })
        )}
      </KeyboardAwareScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.white },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.white },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING.md, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.sm },
  title: { fontFamily: FONT.extrabold, fontSize: 25, color: COLORS.ink, letterSpacing: -0.5 },
  addButton: { width: 38, height: 38, borderRadius: RADIUS.sm, backgroundColor: COLORS.indigo, alignItems: 'center', justifyContent: 'center' },
  errorText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.danger, paddingHorizontal: SPACING.xl },
  emptyText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub },
  list: { padding: SPACING.xl, paddingTop: SPACING.sm, gap: SPACING.md },
  addForm: { flexDirection: 'row', gap: SPACING.sm },
  addInput: { flex: 1, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm, padding: SPACING.md, fontFamily: FONT.regular, fontSize: TEXT_SIZE.md, color: COLORS.text },
  addSaveButton: { paddingHorizontal: SPACING.lg, borderRadius: RADIUS.sm, backgroundColor: COLORS.indigo, alignItems: 'center', justifyContent: 'center' },
  addSaveText: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.sm, color: COLORS.white },
  card: { borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.xl, padding: SPACING.lg },
  cardTop: { flexDirection: 'row', gap: 13, alignItems: 'center' },
  avatar: { width: 54, height: 54, borderRadius: RADIUS.md, overflow: 'hidden' },
  name: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.base, color: COLORS.ink },
  nameOff: { color: COLORS.sub },
  sub: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginTop: 3 },
  access: { marginTop: SPACING.md, paddingTop: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.borderLight, gap: SPACING.sm },
  accessOn: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.sm, color: COLORS.success },
  accessActions: { flexDirection: 'row', gap: SPACING.sm },
  accessBtn: { flex: 1, height: 40, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(11,17,32,.12)', alignItems: 'center', justifyContent: 'center', paddingHorizontal: SPACING.sm },
  accessBtnText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.ink },
  switchTrack: { width: 48, height: 28, borderRadius: 14, padding: 3, flexDirection: 'row', alignItems: 'center' },
  switchKnob: { width: 22, height: 22, borderRadius: 11, backgroundColor: COLORS.white },
});
