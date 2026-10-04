// «Пожаловаться» на отзыв — Apple Guideline 1.2 (пользовательский контент).
// Флажок в строке с датой отзыва → шторка с причинами → report_review (0039).
// Гостю — приглашение войти: жалоба привязана к аккаунту, чтобы её нельзя
// было накрутить анонимно. Свой отзыв сервер пожаловаться не даст.
// Шторка своя, а не Alert: на Android Alert вмещает только три кнопки.
import { useState } from 'react';
import { View, Text, StyleSheet, Modal, Pressable, Alert, ActivityIndicator } from 'react-native';
import { router } from 'expo-router';
import { Flag } from 'lucide-react-native';
import PressableScale from '@/components/PressableScale';
import { COLORS, SPACING, RADIUS, FONT, TEXT_SIZE } from '@/theme/tokens';
import { useAuthStore } from '@/utils/auth/store';
import { reportReview } from '@/utils/supabase/reviews';
import { t } from '@/utils/i18n';
import { friendlyError } from '@/utils/errors';

const REASONS = ['spam', 'offensive', 'fake', 'other'];

export default function ReportReviewButton({ reviewId }) {
  const uid = useAuthStore((s) => s.uid);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);

  function start() {
    if (!uid) {
      Alert.alert(t('report.signInTitle'), t('report.signInText'), [
        { text: t('common.23'), style: 'cancel' },
        { text: t('report.signIn'), onPress: () => router.push('/(auth)/login') },
      ]);
      return;
    }
    setOpen(true);
  }

  async function send(reason) {
    setSending(true);
    try {
      await reportReview(reviewId, reason);
      setOpen(false);
      Alert.alert(t('report.sentTitle'), t('report.sentText'));
    } catch (e) {
      setOpen(false);
      Alert.alert(t('report.failed'), friendlyError(e, t('common.24')));
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <PressableScale style={styles.button} onPress={start} accessibilityLabel={t('report.action')}>
        <Flag size={12} color={COLORS.sub} />
        <Text style={styles.buttonText}>{t('report.action')}</Text>
      </PressableScale>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <Pressable style={styles.backdrop} onPress={() => !sending && setOpen(false)}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            <Text style={styles.title}>{t('report.title')}</Text>
            <Text style={styles.subtitle}>{t('report.subtitle')}</Text>
            {sending ? (
              <ActivityIndicator style={{ marginVertical: SPACING.xl }} color={COLORS.indigo} />
            ) : (
              REASONS.map((r) => (
                <PressableScale key={r} style={styles.reason} onPress={() => send(r)}>
                  <Text style={styles.reasonText}>{t('report.reason.' + r)}</Text>
                </PressableScale>
              ))
            )}
            <PressableScale style={styles.cancel} onPress={() => setOpen(false)} disabled={sending}>
              <Text style={styles.cancelText}>{t('common.23')}</Text>
            </PressableScale>
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  button: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4, paddingLeft: SPACING.sm },
  buttonText: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.xs, color: COLORS.sub },
  backdrop: { flex: 1, backgroundColor: 'rgba(11,17,32,.4)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: COLORS.white, borderTopLeftRadius: RADIUS.xl, borderTopRightRadius: RADIUS.xl, padding: SPACING.xl, paddingBottom: 36, gap: SPACING.sm },
  title: { fontFamily: FONT.extrabold, fontSize: TEXT_SIZE.lg, color: COLORS.ink },
  subtitle: { fontFamily: FONT.medium, fontSize: TEXT_SIZE.sm, color: COLORS.sub, marginBottom: SPACING.sm },
  reason: { paddingVertical: 14, paddingHorizontal: SPACING.lg, borderRadius: RADIUS.md, backgroundColor: COLORS.surface },
  reasonText: { fontFamily: FONT.semibold, fontSize: TEXT_SIZE.base, color: COLORS.ink },
  cancel: { alignItems: 'center', paddingVertical: 14, marginTop: SPACING.xs },
  cancelText: { fontFamily: FONT.bold, fontSize: TEXT_SIZE.base, color: COLORS.indigo },
});
