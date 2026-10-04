// Жалобы на отзывы (Apple Guideline 1.2): отзывы с открытыми жалобами и уже
// скрытые. Админ скрывает/возвращает отзыв, отклоняет жалобы или запрещает
// автору писать отзывы (все его отзывы скрываются) — admin_moderate_review, 0039.
import { useCallback, useState } from 'react';
import { View, Text, StyleSheet, FlatList, ActivityIndicator, Alert, RefreshControl } from 'react-native';
import { useFocusEffect } from 'expo-router';
import PressableScale from '@/components/PressableScale';
import StarBadge from '@/components/StarBadge';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { listReviewReports, moderateReview } from '@/utils/supabase/admin';
import { t } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';
import { useSafeTop } from '@/utils/useSafeTop';

export default function AdminReports() {
  const safeTop = useSafeTop(12);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(() => {
    setError(null);
    return listReviewReports()
      .then(setItems)
      .catch((e) => setError(friendlyError(e, t('common.20'))))
      .finally(() => setLoading(false));
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  function act(r, action) {
    const run = async () => {
      setBusyId(r.review_id);
      try {
        await moderateReview(r.review_id, action);
        await load();
      } catch (e) {
        Alert.alert(t('moderation.failed'), friendlyError(e, t('common.24')));
      } finally {
        setBusyId(null);
      }
    };
    if (action === 'ban') {
      Alert.alert(t('moderation.banTitle'), t('moderation.banText', { name: r.client_name }), [
        { text: t('common.23'), style: 'cancel' },
        { text: t('moderation.ban'), style: 'destructive', onPress: run },
      ]);
    } else run();
  }

  return (
    <View style={[styles.screen, { paddingTop: safeTop }]}>
      <Text style={styles.title}>{t('moderation.title')}</Text>
      {loading ? (
        <ActivityIndicator style={{ marginTop: SPACING.xxl }} color={COLORS.indigo} />
      ) : (
        <FlatList
          data={items}
          keyExtractor={(r) => r.review_id}
          contentContainerStyle={styles.list}
          refreshControl={<RefreshControl refreshing={false} onRefresh={load} tintColor={COLORS.indigo} />}
          ListEmptyComponent={<Text style={styles.empty}>{error || t('moderation.empty')}</Text>}
          renderItem={({ item: r }) => (
            <View style={[styles.card, r.hidden_at && styles.cardHidden]}>
              <View style={styles.row}>
                <Text style={styles.name} numberOfLines={1}>
                  {r.client_name}
                  {r.author_banned ? ` · ${t('moderation.banned')}` : ''}
                </Text>
                <StarBadge rating={r.rating} />
              </View>
              <Text style={styles.meta}>{r.business_name}</Text>
              {r.comment ? <Text style={styles.comment}>{r.comment}</Text> : null}
              <Text style={styles.meta}>
                {r.open_reports > 0
                  ? t('moderation.reports', { n: r.open_reports, reasons: (r.reasons || []).map((x) => t('report.reason.' + x)).join(', ') })
                  : t('moderation.hiddenNoReports')}
                {r.hidden_at ? ` · ${t('moderation.hidden')}` : ''}
              </Text>
              {busyId === r.review_id ? (
                <ActivityIndicator color={COLORS.indigo} />
              ) : (
                <View style={styles.actions}>
                  {r.hidden_at ? (
                    <Action label={t('moderation.restore')} onPress={() => act(r, 'restore')} />
                  ) : (
                    <Action label={t('moderation.hide')} danger onPress={() => act(r, 'hide')} />
                  )}
                  {r.open_reports > 0 && <Action label={t('moderation.dismiss')} onPress={() => act(r, 'dismiss')} />}
                  {!r.author_banned && <Action label={t('moderation.ban')} danger onPress={() => act(r, 'ban')} />}
                </View>
              )}
            </View>
          )}
        />
      )}
    </View>
  );
}

function Action({ label, onPress, danger }) {
  return (
    <PressableScale style={[styles.action, danger && styles.actionDanger]} onPress={onPress}>
      <Text style={[styles.actionText, danger && { color: COLORS.danger }]}>{label}</Text>
    </PressableScale>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: COLORS.white },
  title: { fontFamily: FONT.extrabold, fontSize: TEXT_SIZE.xxl, color: COLORS.ink, letterSpacing: -0.6, paddingHorizontal: SPACING.xl, paddingBottom: SPACING.md },
  list: { padding: SPACING.xl, paddingTop: SPACING.sm, gap: SPACING.sm },
  card: { padding: 14, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md, gap: 6 },
  cardHidden: { backgroundColor: COLORS.surface },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING.md },
  name: { flex: 1, fontFamily: FONT.bold, fontSize: TEXT_SIZE.md, color: COLORS.ink },
  comment: { fontFamily: FONT.regular, fontSize: TEXT_SIZE.md, color: COLORS.text, lineHeight: 20 },
  meta: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.sub },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, marginTop: SPACING.xs },
  action: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: RADIUS.pill, borderWidth: 1, borderColor: COLORS.border },
  actionDanger: { borderColor: 'rgba(208,65,47,.3)' },
  actionText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.sm, color: COLORS.ink },
  empty: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, textAlign: 'center', marginTop: SPACING.lg },
});
