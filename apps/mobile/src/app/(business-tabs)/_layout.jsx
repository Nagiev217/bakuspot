import { useEffect } from 'react';
import { Tabs } from 'expo-router';
import { House, Calendar, Users, User, Contact } from 'lucide-react-native';
import { COLORS } from '@/theme/tokens';
import { registerForPush } from '@/utils/notifications';
import { useAuthStore } from '@/utils/auth/store';
import { t } from '@/utils/i18n';

export default function BusinessTabsLayout() {
  // TEMP: админ в бизнес-режиме (тестовый салон) — как владелец.
  const isOwner = useAuthStore((s) => s.role === 'business_owner' || s.role === 'admin');
  // Владелец/сотрудник заходит в бизнес-режим — здесь push уже имеет явную
  // пользу (уведомление о новой брони), поэтому спрашиваем разрешение сразу
  // при входе, а не откладываем до первого события. Тихо no-op'ает при отказе.
  useEffect(() => {
    registerForPush();
  }, []);

  return (
    // lazy: false — см. тот же комментарий в (client-tabs)/_layout.jsx.
    <Tabs screenOptions={{ headerShown: false, tabBarActiveTintColor: COLORS.indigo, tabBarInactiveTintColor: '#A3AAB8', lazy: false }}>
      <Tabs.Screen
        name="index"
        options={{ title: t('business_tabs_layout.1'), tabBarIcon: ({ color, size }) => <House color={color} size={size} /> }}
      />
      <Tabs.Screen
        name="calendar"
        options={{ title: t('common.33'), tabBarIcon: ({ color, size }) => <Calendar color={color} size={size} /> }}
      />
      {/* База клиентов — только владельцу: список телефонов и сумм это его
          актив, и ушедший мастер не должен уносить его с собой. */}
      <Tabs.Screen
        name="clients"
        options={{
          title: t('business_tabs_layout.2'),
          href: isOwner ? undefined : null,
          tabBarIcon: ({ color, size }) => <Contact color={color} size={size} />,
        }}
      />
      {/* Команду (мастера, выходные, доступы) ведёт только владелец —
          мастер видит своё расписание во вкладках «Сегодня» и «Календарь». */}
      <Tabs.Screen
        name="team"
        options={{
          title: t('common.35'),
          href: isOwner ? undefined : null,
          tabBarIcon: ({ color, size }) => <Users color={color} size={size} />,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{ title: t('common.14'), tabBarIcon: ({ color, size }) => <User color={color} size={size} /> }}
      />
    </Tabs>
  );
}
