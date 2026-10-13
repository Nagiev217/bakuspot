// TEMP (для тестов, потом удалить вместе с пометками TEMP в приложении):
// даёт админ-аккаунту собственный тестовый салон, чтобы из профиля можно было
// переключиться в бизнес-режим. Салон не опубликован — клиенты его не видят.
// Роль аккаунта остаётся 'admin'; привязка — profiles.business_id + owner_id.
//
// Запуск:  cd scripts && node --env-file=.env dev-admin-salon.js [email]
// Убрать:  node --env-file=.env dev-admin-salon.js [email] --remove
'use strict';
const { createClient } = require('@supabase/supabase-js');

const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
});
const SALON_NAME = 'Admin Test Salon';

async function findUserByEmail(email) {
  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const found = data.users.find((u) => u.email?.toLowerCase() === email);
    if (found) return found;
    if (data.users.length < 200) return null;
  }
}

async function main() {
  const email = (process.argv.find((a) => a.includes('@')) || 'doich3609@gmail.com').trim().toLowerCase();
  const remove = process.argv.includes('--remove');
  const user = await findUserByEmail(email);
  if (!user) throw new Error(`Пользователь ${email} не найден`);
  const { data: p, error: pe } = await admin.from('profiles').select('role, business_id, must_change_password').eq('id', user.id).single();
  if (pe) throw pe;
  if (p.role !== 'admin') throw new Error(`${email} — не админ (роль ${p.role})`);

  if (remove) {
    if (!p.business_id) return console.log('У админа нет тестового салона — нечего убирать.');
    const bid = p.business_id;
    const { data: b } = await admin.from('businesses').select('name, owner_id').eq('id', bid).single();
    if (b?.owner_id !== user.id || b?.name !== SALON_NAME) throw new Error(`Салон ${bid} не похож на тестовый (${b?.name}) — не трогаю`);
    const { data: bks } = await admin.from('bookings').select('id').eq('business_id', bid);
    const ids = (bks || []).map((x) => x.id);
    if (ids.length) await admin.from('notification_outbox').delete().in('booking_id', ids);
    await admin.from('bookings').delete().eq('business_id', bid);
    await admin.from('business_members').delete().eq('business_id', bid);
    const un = await admin.rpc('admin_unlink_business', { p_business_id: bid });
    if (un.error) throw un.error;
    const del = await admin.from('businesses').delete().eq('id', bid);
    if (del.error) throw del.error;
    return console.log(`✓ тестовый салон удалён, ${email} снова просто админ`);
  }

  if (p.business_id) return console.log(`У ${email} уже есть салон ${p.business_id} — бизнес-режим доступен.`);

  // admin_create_business делает аккаунт владельцем и требует смены пароля —
  // сразу возвращаем роль admin и прежний флаг пароля, привязка к салону остаётся.
  const { data: bid, error: ce } = await admin.rpc('admin_create_business', {
    p_owner_id: user.id, p_name: SALON_NAME, p_category_id: 'barber', p_city: 'Bakı',
    p_district: 'Nəsimi', p_address: null, p_phone: '+994500000000', p_paid_until: null,
  });
  if (ce) throw ce;
  const ra = await admin.rpc('set_platform_admin', { p_user_id: user.id, p_on: true });
  if (ra.error) throw ra.error;
  const mc = await admin.from('profiles').update({ must_change_password: p.must_change_password }).eq('id', user.id);
  if (mc.error) throw mc.error;

  const { data: after } = await admin.from('profiles').select('role, business_id, must_change_password').eq('id', user.id).single();
  console.log(`✓ ${email}: роль ${after.role}, салон ${after.business_id} («${SALON_NAME}», не опубликован)`);
  console.log('  Перезайдите в приложение — в профиле появится кнопка «Бизнес».');
}

main().catch((e) => {
  console.error('Не получилось:', e.message || e);
  process.exit(1);
});
