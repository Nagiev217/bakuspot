// Карточка салона для admin: продлить подписку после оплаты в WhatsApp,
// заблокировать/разблокировать, сбросить пароль владельцу.
import { useCallback, useState } from 'react';
import { View, Text, StyleSheet, ScrollView, ActivityIndicator, Alert } from 'react-native';
import { router, useLocalSearchParams, useFocusEffect } from 'expo-router';
import { ArrowLeft } from 'lucide-react-native';
import PressableScale from '@/components/PressableScale';
import CredentialsCard from '@/components/CredentialsCard';
import {
  listAllBusinessesAdmin,
  setSubscription,
  setBusinessStatus,
  resetPassword,
  subscriptionBadge,
  bakuTodayISO,
  addMonthsISO,
  formatDateRu,
} from '@/utils/supabase/admin';
import { friendlyError } from '@/utils/errors';
import { getSetupStatus } from '@/utils/supabase/business';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { t } from '@/utils/i18n';
import { useSafeTop } from '@/utils/useSafeTop';

const EXTEND = [1, 3, 6, 12];
const setupSteps = () => [
  ['description', t('admin_business_id.1')],
  ['location', t('map.addressOnMap')],
  ['photos', t('admin_business_id.2')],
  ['masters', t('common.47')],
  ['schedule', t('common.26')],
  ['services', t('common.48')],
];

export default function AdminBusinessCard() {
  const safeTop = useSafeTop(12);
  const { id } = useLocalSearchParams();
  const [b, setB] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [creds, setCreds] = useState(null);
  const [setup, setSetup] = useState(null);

  const load = useCallback(() => {
    getSetupStatus(id).then(setSetup).catch(() => setSetup(null));
    listAllBusinessesAdmin()
      .then((list) => setB(list.find((x) => x.id === id) ?? null))
      .catch((e) => Alert.alert(t('admin_business_id.3'), friendlyError(e)))
      .finally(() => setLoading(false));
  }, [id]);

  useFocusEffect(load);

  async function run(fn) {
    setBusy(true);
    try {
      await fn();
      load();
    } catch (e) {
      Alert.alert(t('common.39'), friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  // Продление считается от даты окончания, а если подписка уже истекла или
  // её не было — от сегодня, чтобы оплаченные месяцы не «сгорали».
  function extend(months) {
    const today = bakuTodayISO();
    const from = b.paid_until && b.paid_until > today ? b.paid_until : today;
    const next = addMonthsISO(from, months);
    Alert.alert(t('admin_business_id.4'), t('admin_business_id.5', { name: b.name, p1: formatDateRu(next) }), [
      { text: t('common.23'), style: 'cancel' },
      { text: t('admin_business_id.6'), onPress: () => run(() => setSubscription(b.id, next)) },
    ]);
  }

  function toggleBlock() {
    const blocking = b.status === 'active';
    Alert.alert(
      blocking ? t('admin_business_id.7') : t('admin_business_id.8'),
      blocking ? t('admin_business_id.9') : t('admin_business_id.10'),
      [
        { text: t('common.23'), style: 'cancel' },
        { text: blocking ? t('admin_business_id.11') : t('admin_business_id.12'), style: blocking ? 'destructive' : 'default', onPress: () => run(() => setBusinessStatus(b.id, blocking ? 'blocked' : 'active')) },
      ]
    );
  }

  function resetOwner() {
    Alert.alert(t('admin_business_id.13'), t('admin_business_id.14'), [
      { text: t('common.23'), style: 'cancel' },
      {
        text: t('common.34'),
        style: 'destructive',
        onPress: () =>
          run(async () => {
            const res = await resetPassword(b.owner_id);
            setCreds(res);
          }),
      },
    ]);
  }

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={COLORS.indigo} />
      </View>
    );
  }
  if (!b) {
    return (
      <View style={styles.center}>
        <Text style={styles.muted}>{t('common.49')}</Text>
      </View>
    );
  }

  const badge = subscriptionBadge(b);

  return (
    <ScrollView contentContainerStyle={[styles.screen, { paddingTop: safeTop }]}>
      <View style={styles.header}>
        <PressableScale style={styles.back} onPress={() => router.back()}>
          <ArrowLeft size={17} color={COLORS.ink} />
        </PressableScale>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.title} numberOfLines={1}>{b.name}</Text>
          <Text style={styles.muted}>{[b.city, b.district].filter(Boolean).join(' · ')}</Text>
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('admin_business_id.15')}</Text>
        <Text style={styles.big}>
          {b.published_at
            ? t('admin_business_id.16', { p0: formatDateRu(b.published_at.slice(0, 10)) })
            : t('admin_business_id.17', { p0: setup ? setupSteps().filter(([k]) => setup[k]).length : '…' })}
        </Text>
        {!b.published_at && setup && (
          <Text style={styles.muted}>
            {setupSteps().map(([k, label]) => `${setup[k] ? '✓' : '○'} ${label}`).join('   ')}
          </Text>
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('common.9')}</Text>
        <Text style={styles.big}>{badge.label}</Text>
        <Text style={styles.label}>{t('admin_business_id.18')}</Text>
        <View style={styles.chips}>
          {EXTEND.map((m) => (
            <PressableScale key={m} style={styles.chip} onPress={() => extend(m)} disabled={busy}>
              <Text style={styles.chipText}>+{m}{' '}{t('common.10')}</Text>
            </PressableScale>
          ))}
        </View>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('common.11')}</Text>
        <Text style={styles.value}>{b.owner_name || '—'}</Text>
        <Text style={styles.muted} selectable>{b.owner_email || '—'}</Text>
        {b.owner_phone ? <Text style={styles.muted} selectable>{b.owner_phone}</Text> : null}
        {b.owner_id ? (
          <PressableScale style={styles.outline} onPress={resetOwner} disabled={busy}>
            <Text style={styles.outlineText}>{t('admin_business_id.19')}</Text>
          </PressableScale>
        ) : null}
      </View>

      {creds && (
        <CredentialsCard
          title={t('admin_business_id.20')}
          name={b.owner_name}
          email={creds.email}
          password={creds.password}
          phone={b.owner_phone || b.phone}
          businessName={b.name}
        />
      )}

      <View style={styles.card}>
        <Text style={styles.cardTitle}>{t('common.4')}</Text>
        <Text style={styles.muted}>{t('admin_business_id.21')}{' '}{b.upcoming_bookings}</Text>
        <PressableScale style={styles.outline} onPress={() => router.push(`/salon/${b.id}`)}>
          <Text style={styles.outlineText}>{t('admin_business_id.22')}</Text>
        </PressableScale>
        {/* Салон, закрытый удалением аккаунта владельца (0039), вернуть нельзя — владельца больше нет. */}
        {b.status !== 'closed' ? (
          <PressableScale style={[styles.outline, b.status === 'active' && styles.danger]} onPress={toggleBlock} disabled={busy}>
            <Text style={[styles.outlineText, b.status === 'active' && { color: COLORS.danger }]}>
              {b.status === 'active' ? t('admin_business_id.11') : t('admin_business_id.12')}
            </Text>
          </PressableScale>
        ) : null}
      </View>

      {busy && <ActivityIndicator color={COLORS.indigo} />}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { padding: SPACING.xl, gap: SPACING.md, backgroundColor: COLORS.white, flexGrow: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.white },
  header: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, marginBottom: SPACING.sm },
  back: { width: 38, height: 38, borderRadius: RADIUS.sm, backgroundColor: COLORS.surface, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: FONT.extrabold, fontSize: TEXT_SIZE.xl, color: COLORS.ink, letterSpacing: -0.5 },
  muted: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub },
  card: { borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.lg, padding: SPACING.lg, gap: SPACING.sm },
  cardTitle: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.sm, color: COLORS.sub },
  big: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.lg, color: COLORS.ink },
  value: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.base, color: COLORS.ink },
  label: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginTop: SPACING.xs },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  chip: { paddingVertical: SPACING.sm, paddingHorizontal: SPACING.md, borderRadius: RADIUS.pill, backgroundColor: COLORS.indigo50 },
  chipText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.indigo },
  outline: { height: 44, borderRadius: RADIUS.md, borderWidth: 1, borderColor: 'rgba(11,17,32,.12)', alignItems: 'center', justifyContent: 'center', marginTop: SPACING.xs },
  outlineText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.ink },
  danger: { borderColor: 'rgba(208,65,47,.35)' },
});
