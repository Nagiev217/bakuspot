// Карточка клиента: счётчики, заметка владельца, история визитов.
//
// client_key приходит параметром запроса, а не частью пути: ключ — это
// телефон вида +994501112233, и «+» в сегменте пути пришлось бы кодировать
// вручную.
//
// Сводку по клиенту берём из того же my_clients с поиском по его номеру —
// отдельной функции «один клиент» нет намеренно, чтобы счётчики считались
// ровно одним запросом и не разошлись между экранами.
import { useCallback, useState } from 'react';
import { View, Text, TextInput, StyleSheet, ActivityIndicator, Linking, Alert } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { ArrowLeft, Phone, Star, TriangleAlert } from 'lucide-react-native';
import PressableScale from '@/components/PressableScale';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { listClients, clientHistory, saveClient } from '@/utils/supabase/clients';
import { formatPhone } from '@/utils/phone';
import { dayMonthShort } from '@/utils/i18n/dates';
import { t } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';
import { useSafeTop } from '@/utils/useSafeTop';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

const STATUS_COLOR = {
  completed: COLORS.success,
  no_show: COLORS.danger,
  cancelled: COLORS.sub,
  confirmed: COLORS.indigo,
  pending: COLORS.warning,
  proposed: COLORS.warning,
};

function fullDate(iso) {
  const d = new Date(new Date(iso).getTime() + 4 * 3600e3);
  const time = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${dayMonthShort(d.getUTCDate(), d.getUTCMonth())} ${d.getUTCFullYear()} · ${time}`;
}

export default function BusinessClient() {
  const safeTop = useSafeTop(12);
  const { key } = useLocalSearchParams();
  const clientKey = Array.isArray(key) ? key[0] : key;
  const [client, setClient] = useState(null);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [note, setNote] = useState('');
  const [noteDirty, setNoteDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    if (!clientKey) {
      setLoading(false);
      return;
    }
    setError(null);
    Promise.all([listClients({ query: clientKey, limit: 500 }), clientHistory(clientKey)])
      .then(([list, hist]) => {
        const found = (list || []).find((c) => c.client_key === clientKey) ?? null;
        setClient(found);
        setHistory(hist);
        // Не перетираем то, что владелец уже набрал и не сохранил.
        if (!noteDirty) setNote(found?.note ?? '');
      })
      .catch((e) => setError(friendlyError(e, t('common.20'))))
      .finally(() => setLoading(false));
  }, [clientKey, noteDirty]);

  useFocusEffect(load);

  async function persist(patch) {
    setSaving(true);
    try {
      await saveClient({ clientKey, ...patch });
      if (patch.note !== undefined) setNoteDirty(false);
      load();
    } catch (e) {
      Alert.alert(t('business_client.1'), friendlyError(e, t('common.20')));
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

  const name = client?.name || t('business_tabs_clients.10');

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: safeTop }]}>
        <PressableScale style={styles.backButton} onPress={() => router.back()} accessibilityLabel={t('common.40')}>
          <ArrowLeft size={17} color={COLORS.ink} />
        </PressableScale>
        <Text style={styles.title} numberOfLines={1}>
          {name}
        </Text>
      </View>

      {error && <Text style={styles.errorText}>{error}</Text>}

      {!client ? (
        <Text style={styles.emptyText}>{t('business_client.2')}</Text>
      ) : (
        <KeyboardAwareScrollView bottomOffset={24} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
          {/* Телефон и звонок — то, зачем владелец чаще всего сюда заходит. */}
          <View style={styles.topCard}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.phone}>{client.phone ? formatPhone(client.phone) : t('business_tabs_clients.11')}</Text>
              {client.first_visit && (
                <Text style={styles.since}>{t('business_client.3', { date: fullDate(client.first_visit).split(' · ')[0] })}</Text>
              )}
            </View>
            {client.phone && (
              <PressableScale
                style={styles.callButton}
                onPress={() => Linking.openURL(`tel:${client.phone}`).catch(() => {})}
                accessibilityLabel={t('business_client.4')}
              >
                <Phone size={17} color={COLORS.white} />
              </PressableScale>
            )}
          </View>

          <View style={styles.statsRow}>
            <Stat value={client.visits} label={t('business_client.5')} />
            <Stat value={`${Number(client.total_spent)} ₼`} label={t('business_client.6')} />
            <Stat value={client.no_shows} label={t('business_client.7')} danger={client.no_shows > 0} />
          </View>

          {(client.top_master || client.top_service) && (
            <View style={styles.favCard}>
              {client.top_master && (
                <Row label={t('business_client.8')} value={client.top_master} />
              )}
              {client.top_service && (
                <Row label={t('business_client.9')} value={client.top_service} />
              )}
              {client.upcoming > 0 && (
                <Row label={t('business_client.10')} value={String(client.upcoming)} accent />
              )}
            </View>
          )}

          {/* Постоянный клиент поднимается в начало списка. */}
          <PressableScale
            style={[styles.vipRow, client.is_vip && styles.vipRowOn]}
            disabled={saving}
            onPress={() => persist({ isVip: !client.is_vip })}
          >
            <Star size={18} color={client.is_vip ? COLORS.star : COLORS.sub} fill={client.is_vip ? COLORS.star : 'transparent'} />
            <Text style={[styles.vipText, client.is_vip && { color: COLORS.ink }]}>
              {client.is_vip ? t('business_client.11') : t('business_client.12')}
            </Text>
            {saving && <ActivityIndicator size="small" color={COLORS.sub} />}
          </PressableScale>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>{t('business_client.13')}</Text>
            <TextInput
              style={styles.noteInput}
              placeholder={t('business_client.14')}
              placeholderTextColor={COLORS.sub}
              value={note}
              onChangeText={(v) => {
                setNote(v);
                setNoteDirty(true);
              }}
              multiline
              maxLength={2000}
            />
            {noteDirty && (
              <PressableScale style={styles.saveButton} disabled={saving} onPress={() => persist({ note })}>
                {saving ? (
                  <ActivityIndicator color={COLORS.white} />
                ) : (
                  <Text style={styles.saveText}>{t('common.68')}</Text>
                )}
              </PressableScale>
            )}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>
              {t('business_client.16')} {history.length > 0 && <Text style={styles.sectionCount}>{history.length}</Text>}
            </Text>
            {history.length === 0 ? (
              <Text style={styles.emptyInline}>{t('business_client.17')}</Text>
            ) : (
              history.map((h) => (
                <View key={h.booking_id} style={styles.histRow}>
                  <View style={[styles.dot, { backgroundColor: STATUS_COLOR[h.status] ?? COLORS.sub }]} />
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.histService} numberOfLines={1}>
                      {h.service_name}
                    </Text>
                    <Text style={styles.histMeta} numberOfLines={1}>
                      {fullDate(h.starts_at)}
                      {h.master_name ? ` · ${h.master_name}` : ''}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={styles.histPrice}>{Number(h.price)} ₼</Text>
                    <Text style={[styles.histStatus, { color: STATUS_COLOR[h.status] ?? COLORS.sub }]}>
                      {t(`business_client.status_${h.status}`)}
                    </Text>
                  </View>
                </View>
              ))
            )}
          </View>
        </KeyboardAwareScrollView>
      )}
    </View>
  );
}

function Stat({ value, label, danger }) {
  return (
    <View style={[styles.stat, danger && { backgroundColor: 'rgba(208,65,47,.07)' }]}>
      <Text style={[styles.statValue, danger && { color: COLORS.danger }]}>{value ?? 0}</Text>
      <Text style={styles.statLabel} numberOfLines={2}>
        {label}
      </Text>
    </View>
  );
}

function Row({ label, value, accent }) {
  return (
    <View style={styles.row}>
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={[styles.rowValue, accent && { color: COLORS.indigo }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.white },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.white },
  header: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.sm },
  backButton: { width: 44, height: 44, borderRadius: RADIUS.sm, backgroundColor: COLORS.surface, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, fontFamily: FONT.extrabold, fontSize: 20, color: COLORS.ink, letterSpacing: -0.4 },
  errorText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.danger, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.sm },
  body: { padding: SPACING.xl, paddingTop: SPACING.sm, gap: SPACING.md, paddingBottom: SPACING.xxl * 2 },

  topCard: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, backgroundColor: COLORS.indigo100, borderRadius: RADIUS.md, padding: 14 },
  phone: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.lg, color: COLORS.ink },
  since: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginTop: 2 },
  callButton: { width: 44, height: 44, borderRadius: RADIUS.sm, backgroundColor: COLORS.indigo, alignItems: 'center', justifyContent: 'center' },

  statsRow: { flexDirection: 'row', gap: SPACING.sm },
  stat: { flex: 1, backgroundColor: COLORS.surface, borderRadius: RADIUS.sm, paddingVertical: SPACING.md, paddingHorizontal: SPACING.sm, gap: 2 },
  statValue: { fontFamily: FONT.extrabold, fontSize: 19, color: COLORS.ink, letterSpacing: -0.4 },
  statLabel: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.sub, lineHeight: 14 },

  favCard: { borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, paddingHorizontal: 14 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING.md, paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: COLORS.borderLight },
  rowLabel: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.md, color: COLORS.sub },
  rowValue: { flex: 1, textAlign: 'right', fontFamily: FONT.semibold, fontSize: TEXT_SIZE.md, color: COLORS.ink },

  vipRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, height: 52, paddingHorizontal: 14, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md },
  vipRowOn: { backgroundColor: 'rgba(245,166,35,.07)', borderColor: 'rgba(245,166,35,.3)' },
  vipText: { flex: 1, fontFamily: FONT.semibold, fontSize: TEXT_SIZE.md, color: COLORS.sub },

  section: { gap: SPACING.sm },
  sectionTitle: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.ink },
  sectionCount: { fontFamily: FONT.medium, color: COLORS.sub },
  noteInput: {
    minHeight: 92, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm,
    padding: SPACING.md, fontFamily: FONT.regular, fontSize: TEXT_SIZE.md, color: COLORS.text,
    textAlignVertical: 'top',
  },
  saveButton: { height: 46, borderRadius: RADIUS.sm, backgroundColor: COLORS.indigo, alignItems: 'center', justifyContent: 'center' },
  saveText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.white },

  histRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: COLORS.borderLight },
  dot: { width: 8, height: 8, borderRadius: 4 },
  histService: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.md, color: COLORS.ink },
  histMeta: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.sub, marginTop: 2 },
  histPrice: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.ink },
  histStatus: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, marginTop: 2 },

  emptyText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, textAlign: 'center', paddingVertical: SPACING.xxl },
  emptyInline: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub },
});
