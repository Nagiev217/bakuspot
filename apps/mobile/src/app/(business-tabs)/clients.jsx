// База клиентов салона. Счётчики приходят с сервера (my_clients, 0045):
// они считаются из bookings при каждом запросе, поэтому не могут разойтись
// с реальными записями.
//
// Вкладка только для владельца — см. href: null в _layout.jsx. Список
// телефонов и сумм это актив владельца, и ушедший мастер не должен уносить
// его с собой.
import { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, StyleSheet, FlatList, ActivityIndicator } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { Search, Star, TriangleAlert, X } from 'lucide-react-native';
import PressableScale from '@/components/PressableScale';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { useAuthStore } from '@/utils/auth/store';
import { listClients, clientsSummary } from '@/utils/supabase/clients';
import { formatPhone } from '@/utils/phone';
import { tintFor } from '@/utils/tint';
import { dayMonthShort } from '@/utils/i18n/dates';
import { t, tn } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';
import { useSafeTop } from '@/utils/useSafeTop';

function shortDate(iso) {
  if (!iso) return null;
  const d = new Date(new Date(iso).getTime() + 4 * 3600e3);
  return dayMonthShort(d.getUTCDate(), d.getUTCMonth());
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts[1]?.[0] ?? '')).toUpperCase();
}

export default function BusinessClients() {
  const safeTop = useSafeTop(12);
  const businessId = useAuthStore((s) => s.businessId);
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(null);
  const loadedOnce = useRef(false);

  const load = useCallback(
    (q) => {
      if (!businessId) {
        setLoading(false);
        return;
      }
      if (!loadedOnce.current) setLoading(true);
      setError(null);
      Promise.all([listClients({ query: q || null }), clientsSummary()])
        .then(([list, sum]) => {
          setItems(list);
          setSummary(sum);
          loadedOnce.current = true;
        })
        .catch((e) => setError(friendlyError(e, t('common.20'))))
        .finally(() => {
          setLoading(false);
          setSearching(false);
        });
    },
    [businessId],
  );

  // Поиск не на каждую букву: ждём, пока владелец закончит набирать.
  useEffect(() => {
    if (!businessId) return;
    if (loadedOnce.current) setSearching(true);
    const id = setTimeout(() => load(query.trim()), query ? 350 : 0);
    return () => clearTimeout(id);
  }, [query, businessId, load]);

  useFocusEffect(
    useCallback(() => {
      if (loadedOnce.current) load(query.trim());
    }, [load, query]),
  );

  if (!businessId) {
    return (
      <View style={styles.center}>
        <Text style={styles.emptyText}>{t('common.25')}</Text>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={[styles.header, { paddingTop: safeTop }]}>
        <Text style={styles.title}>{t('business_tabs_clients.1')}</Text>
      </View>

      <View style={styles.searchWrap}>
        <Search size={17} color={COLORS.sub} />
        <TextInput
          style={styles.searchInput}
          placeholder={t('business_tabs_clients.2')}
          placeholderTextColor={COLORS.sub}
          value={query}
          onChangeText={setQuery}
          autoCorrect={false}
          returnKeyType="search"
        />
        {searching ? (
          <ActivityIndicator size="small" color={COLORS.sub} />
        ) : query ? (
          <PressableScale onPress={() => setQuery('')} accessibilityLabel={t('business_tabs_clients.3')}>
            <X size={17} color={COLORS.sub} />
          </PressableScale>
        ) : null}
      </View>

      {error && <Text style={styles.errorText}>{error}</Text>}

      {loading ? (
        <ActivityIndicator style={{ marginTop: SPACING.xxl }} color={COLORS.indigo} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(c) => c.client_key}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            // Сводку показываем только для полной базы: при поиске она
            // относилась бы не к тому, что на экране.
            summary && !query ? (
              <View style={styles.summary}>
                <Stat value={summary.total} label={t('business_tabs_clients.4')} />
                <Stat value={summary.regulars} label={t('business_tabs_clients.5')} />
                <Stat value={summary.new_this_month} label={t('business_tabs_clients.6')} />
                <Stat value={summary.lapsed} label={t('business_tabs_clients.7')} muted />
              </View>
            ) : null
          }
          ListEmptyComponent={
            <Text style={styles.emptyText}>
              {query ? t('business_tabs_clients.8') : t('business_tabs_clients.9')}
            </Text>
          }
          renderItem={({ item: c }) => {
            const name = c.name || t('business_tabs_clients.10');
            return (
              <PressableScale
                style={styles.card}
                onPress={() => router.push({ pathname: '/business-client', params: { key: c.client_key } })}
              >
                <View style={[styles.avatar, { backgroundColor: tintFor(c.client_key)[0] }]}>
                  <Text style={styles.avatarText}>{initials(name)}</Text>
                </View>

                <View style={{ flex: 1, minWidth: 0 }}>
                  <View style={styles.nameRow}>
                    {c.is_vip && <Star size={14} color={COLORS.star} fill={COLORS.star} />}
                    <Text style={styles.name} numberOfLines={1}>
                      {name}
                    </Text>
                  </View>
                  <Text style={styles.sub} numberOfLines={1}>
                    {c.phone ? formatPhone(c.phone) : t('business_tabs_clients.11')}
                  </Text>
                  <View style={styles.metaRow}>
                    <Text style={styles.meta}>
                      {c.visits > 0 ? tn('plural.visits', c.visits) : t('business_tabs_clients.12')}
                    </Text>
                    {c.last_visit && <Text style={styles.meta}>· {shortDate(c.last_visit)}</Text>}
                    {c.upcoming > 0 && (
                      <Text style={[styles.meta, { color: COLORS.indigo }]}>· {t('business_tabs_clients.13')}</Text>
                    )}
                  </View>
                  {c.note ? (
                    <Text style={styles.note} numberOfLines={1}>
                      {c.note}
                    </Text>
                  ) : null}
                </View>

                <View style={styles.right}>
                  {Number(c.total_spent) > 0 && <Text style={styles.spent}>{Number(c.total_spent)} ₼</Text>}
                  {c.no_shows > 0 && (
                    <View style={styles.noShow}>
                      <TriangleAlert size={12} color={COLORS.danger} />
                      <Text style={styles.noShowText}>{c.no_shows}</Text>
                    </View>
                  )}
                </View>
              </PressableScale>
            );
          }}
        />
      )}
    </View>
  );
}

function Stat({ value, label, muted }) {
  return (
    <View style={styles.stat}>
      <Text style={[styles.statValue, muted && { color: COLORS.sub }]}>{value ?? 0}</Text>
      <Text style={styles.statLabel} numberOfLines={2}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.white },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.white, padding: SPACING.xl },
  header: { paddingHorizontal: SPACING.xl, paddingBottom: SPACING.sm },
  title: { fontFamily: FONT.extrabold, fontSize: 25, color: COLORS.ink, letterSpacing: -0.5 },
  searchWrap: {
    flexDirection: 'row', alignItems: 'center', gap: SPACING.sm,
    marginHorizontal: SPACING.xl, marginBottom: SPACING.md,
    paddingHorizontal: 14, height: 46,
    backgroundColor: COLORS.surface, borderRadius: RADIUS.sm,
  },
  searchInput: { flex: 1, fontFamily: FONT.medium, fontSize: TEXT_SIZE.md, color: COLORS.text, padding: 0 },
  errorText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.danger, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.sm },
  list: { paddingHorizontal: SPACING.xl, paddingBottom: SPACING.xxl, gap: SPACING.sm },

  summary: { flexDirection: 'row', gap: SPACING.sm, marginBottom: SPACING.md },
  stat: { flex: 1, backgroundColor: COLORS.indigo100, borderRadius: RADIUS.sm, paddingVertical: SPACING.md, paddingHorizontal: SPACING.sm, gap: 2 },
  statValue: { fontFamily: FONT.extrabold, fontSize: 20, color: COLORS.ink, letterSpacing: -0.4 },
  statLabel: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.sub, lineHeight: 14 },

  card: { flexDirection: 'row', alignItems: 'center', gap: 13, padding: 14, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md },
  avatar: { width: 46, height: 46, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.ink },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  name: { flex: 1, fontFamily: FONT.bold, fontSize: TEXT_SIZE.base, color: COLORS.ink },
  sub: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginTop: 2 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 3 },
  meta: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.subLight },
  note: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.warning, marginTop: 3 },
  right: { alignItems: 'flex-end', gap: 5 },
  spent: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.ink },
  noShow: { flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: 'rgba(208,65,47,.08)', paddingHorizontal: 6, paddingVertical: 2, borderRadius: RADIUS.pill },
  noShowText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.xs, color: COLORS.danger },
  emptyText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, textAlign: 'center', paddingVertical: SPACING.xxl },
});
