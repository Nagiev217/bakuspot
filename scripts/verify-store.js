// Требования App Store (0039): удаление аккаунта владельцем салона (5.1.1(v))
// и жалобы/модерация отзывов (1.2). Временные данные удаляются в finally.
//
// Запуск: cd scripts && node --env-file=.env verify-store.js
'use strict';
const { createClient } = require('@supabase/supabase-js');

const URL = process.env.SUPABASE_URL;
const ANON = process.env.SUPABASE_ANON_KEY;
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const stamp = Date.now();
const PASS = 'StoreCheck123!';
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : '  — ' + detail}`);
  if (!ok) failed++;
}
const cleanup = { users: [], businesses: [] };

async function user(label, meta = {}) {
  const email = `store-${label}-${stamp}@bookspot.dev`;
  const { data, error } = await admin.auth.admin.createUser({ email, password: PASS, email_confirm: true, user_metadata: { name: label, phone: '+994501234567', lang: 'az', ...meta } });
  if (error) throw error;
  cleanup.users.push(data.user.id);
  const c = createClient(URL, ANON, opts);
  const s = await c.auth.signInWithPassword({ email, password: PASS });
  if (s.error) throw s.error;
  return { uid: data.user.id, c };
}
function nextWeekday(dow, minDays) {
  const d = new Date(Date.now() + minDays * 86400e3);
  while (d.getUTCDay() !== dow) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
async function salon(owner, name) {
  const { data: bid, error } = await admin.rpc('admin_create_business', {
    p_owner_id: owner.uid, p_name: name, p_category_id: 'barber', p_city: 'Bakı',
    p_district: 'Nəsimi', p_address: null, p_phone: '+994500000000', p_paid_until: null,
  });
  if (error) throw error;
  cleanup.businesses.push(bid);
  await owner.c.from('businesses').update({ description: 'Mağaza qaydaları yoxlaması üçün müvəqqəti salon.', lat: 40.4, lng: 49.86 }).eq('id', bid);
  await owner.c.from('business_photos').insert({ business_id: bid, url: 'https://example.com/x.jpg', position: 0 });
  const { data: m } = await owner.c.from('masters').insert({ business_id: bid, name: 'Usta' }).select().single();
  const { data: svc } = await owner.c.from('services').insert({ business_id: bid, name: 'Kəsim', price: 20, duration_min: 45 }).select().single();
  await owner.c.from('service_masters').insert({ service_id: svc.id, master_id: m.id });
  await owner.c.from('master_schedule').insert([1, 2, 3, 4, 5, 6].map((d) => ({ master_id: m.id, day_of_week: d, start_min: 600, end_min: 1140 })));
  const pub = await owner.c.rpc('publish_business', { p_business_id: bid });
  if (pub.error) throw pub.error;
  return { bid, m, svc };
}
async function book(client, s, date, start) {
  const r = await client.c.rpc('create_booking', { p_business_id: s.bid, p_master_id: s.m.id, p_service_id: s.svc.id, p_date: date, p_start: start });
  if (r.error) throw r.error;
  return r.data[0].id;
}

(async () => {
  const anon = createClient(URL, ANON, opts);
  try {
    // ── 1. Владелец удаляет аккаунт ───────────────────────────────────────
    console.log('— Удаление аккаунта владельцем');
    const owner = await user('owner');
    const staff = await user('staff');
    const client = await user('client');
    const s = await salon(owner, `StoreCheck Salon ${stamp}`);
    // мастер с доступом в приложение
    // так же, как Edge Function manage-accounts (create_staff)
    const ls = await admin.rpc('link_staff', { p_business_id: s.bid, p_user_id: staff.uid, p_master_id: s.m.id });
    const { data: st } = await admin.from('profiles').select('role, business_id').eq('id', staff.uid).single();
    check('подготовка: мастер привязан к салону', !ls.error && st?.role === 'staff' && st.business_id === s.bid, ls.error?.message || JSON.stringify(st));
    const day = nextWeekday(2, 3);
    const pendingId = await book(client, s, day, '10:00');
    const confirmedId = await book(client, s, day, '12:00');
    await owner.c.rpc('accept_booking', { p_booking_id: confirmedId });

    const del = await owner.c.rpc('delete_my_account');
    check('владелец может удалить аккаунт', !del.error, del.error?.message);
    const { data: au } = await admin.auth.admin.getUserById(owner.uid);
    check('аккаунт владельца удалён', !au?.user);
    const { data: biz } = await admin.from('businesses').select('status, published_at, owner_id').eq('id', s.bid).single();
    check('салон закрыт и снят с публикации', biz?.status === 'closed' && biz.published_at === null && biz.owner_id === null, JSON.stringify(biz));
    const { data: cat } = await anon.rpc('catalog_businesses', { p_category_id: null, p_query: 'StoreCheck Salon' });
    check('салона нет в каталоге', (cat || []).length === 0, `${cat?.length}`);
    const { data: bks } = await admin.from('bookings').select('id, status, cancel_reason').in('id', [pendingId, confirmedId]);
    check('будущие записи отменены салоном', bks?.length === 2 && bks.every((b) => b.status === 'cancelled' && b.cancel_reason === 'business'), JSON.stringify(bks));
    const { data: out } = await admin.from('notification_outbox').select('type, booking_id').eq('user_id', client.uid).eq('type', 'booking_cancelled');
    check('клиент получил уведомления об отмене', (out || []).length === 2, `${out?.length}`);
    const { data: sp } = await admin.from('profiles').select('role, business_id').eq('id', staff.uid).single();
    const { data: sm } = await admin.from('masters').select('user_id').eq('id', s.m.id).single();
    check('мастер отвязан и стал клиентом', sp?.role === 'client' && sp.business_id === null && sm?.user_id === null, JSON.stringify({ sp, sm }));
    cleanup.users = cleanup.users.filter((u) => u !== owner.uid);

    // ── 2. Жалобы и модерация отзывов ─────────────────────────────────────
    console.log('— Жалобы на отзывы');
    const owner2 = await user('owner2');
    const author = await user('author');
    const reader = await user('reader');
    const mod = await user('admin');
    const pa = await admin.rpc('set_platform_admin', { p_user_id: mod.uid, p_on: true });
    if (pa.error) throw pa.error;
    const s2 = await salon(owner2, `StoreCheck Reviews ${stamp}`);
    const day2 = nextWeekday(3, 3);
    async function reviewed(start, rating, comment) {
      const id = await book(author, s2, day2, start);
      await owner2.c.rpc('accept_booking', { p_booking_id: id });
      await admin.from('bookings').update({ starts_at: new Date(Date.now() - 3 * 3600e3).toISOString(), ends_at: new Date(Date.now() - 2.25 * 3600e3).toISOString() }).eq('id', id);
      const c = await owner2.c.rpc('complete_booking', { p_booking_id: id, p_status: 'completed' });
      if (c.error) throw c.error;
      const r = await author.c.rpc('create_review', { p_booking_id: id, p_rating: rating, p_comment: comment });
      if (r.error) throw r.error;
      return { bookingId: id, reviewId: r.data[0].id };
    }
    const r1 = await reviewed('10:00', 1, 'Pis xidmət, spam test');
    const r2 = await reviewed('12:00', 5, 'Əla');

    const g = await anon.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'spam' });
    check('гость не может пожаловаться (нужен вход)', !!g.error, 'прошло без входа');
    const own = await author.c.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'spam' });
    check('на свой отзыв пожаловаться нельзя', /свой отзыв/.test(own.error?.message || ''), own.error?.message || 'прошло');
    const bad = await reader.c.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'whatever' });
    check('неизвестная причина отклонена', !!bad.error);
    const rep = await reader.c.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'offensive' });
    check('пользователь жалуется на чужой отзыв', !rep.error, rep.error?.message);
    const rep2 = await reader.c.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'offensive' });
    check('повторная жалоба не падает', !rep2.error, rep2.error?.message);
    const own2 = await owner2.c.rpc('report_review', { p_review_id: r1.reviewId, p_reason: 'fake' });
    check('владелец салона тоже может пожаловаться', !own2.error, own2.error?.message);

    const notAdmin = await reader.c.rpc('admin_list_review_reports');
    check('список жалоб — только для админа', !!notAdmin.error);
    const { data: list, error: le } = await mod.c.rpc('admin_list_review_reports');
    const row = (list || []).find((x) => x.review_id === r1.reviewId);
    check('админ видит отзыв с 2 жалобами', !le && row?.open_reports === 2, le?.message || JSON.stringify(row));

    const rating = async () => (await anon.from('businesses').select('rating_avg, review_count').eq('id', s2.bid).single()).data;
    check('рейтинг до скрытия 3.0 (2 отзыва)', JSON.stringify(await rating()) === JSON.stringify({ rating_avg: 3, review_count: 2 }), JSON.stringify(await rating()));
    const h = await mod.c.rpc('admin_moderate_review', { p_review_id: r1.reviewId, p_action: 'hide' });
    check('админ скрывает отзыв', !h.error, h.error?.message);
    const { data: pub } = await anon.from('reviews').select('id').eq('business_id', s2.bid);
    check('скрытый отзыв не виден публично', pub?.length === 1 && pub[0].id === r2.reviewId, JSON.stringify(pub));
    check('рейтинг без скрытого: 5.0 (1 отзыв)', JSON.stringify(await rating()) === JSON.stringify({ rating_avg: 5, review_count: 1 }), JSON.stringify(await rating()));
    const { data: mine } = await author.c.from('reviews').select('id, hidden_at').eq('id', r1.reviewId);
    check('автор видит свой скрытый отзыв', mine?.length === 1 && !!mine[0].hidden_at, JSON.stringify(mine));
    const unhide = await author.c.from('reviews').update({ hidden_at: null }).eq('id', r1.reviewId);
    const { data: still } = await admin.from('reviews').select('hidden_at').eq('id', r1.reviewId).single();
    check('автор не может снять скрытие сам', !!unhide.error && !!still?.hidden_at, unhide.error?.message || 'обновилось');
    const { data: list2 } = await mod.c.rpc('admin_list_review_reports');
    const row2 = (list2 || []).find((x) => x.review_id === r1.reviewId);
    check('после решения жалобы закрыты, отзыв в списке как скрытый', row2?.open_reports === 0 && !!row2?.hidden_at, JSON.stringify(row2));

    const rs = await mod.c.rpc('admin_moderate_review', { p_review_id: r1.reviewId, p_action: 'restore' });
    const { data: pub2 } = await anon.from('reviews').select('id').eq('business_id', s2.bid);
    check('админ возвращает отзыв', !rs.error && pub2?.length === 2, rs.error?.message || JSON.stringify(pub2));

    await reader.c.rpc('report_review', { p_review_id: r2.reviewId, p_reason: 'fake' });
    const ds = await mod.c.rpc('admin_moderate_review', { p_review_id: r2.reviewId, p_action: 'dismiss' });
    const { data: list3 } = await mod.c.rpc('admin_list_review_reports');
    check('отклонённые жалобы закрываются, отзыв остаётся видимым', !ds.error && !(list3 || []).some((x) => x.review_id === r2.reviewId), ds.error?.message || JSON.stringify(list3));

    const ban = await mod.c.rpc('admin_moderate_review', { p_review_id: r1.reviewId, p_action: 'ban' });
    const { data: pub3 } = await anon.from('reviews').select('id').eq('business_id', s2.bid);
    check('блокировка автора скрывает все его отзывы', !ban.error && pub3?.length === 0, ban.error?.message || JSON.stringify(pub3));
    const edit = await author.c.from('reviews').update({ comment: 'yenə' }).eq('id', r2.reviewId);
    check('заблокированный автор не может править отзывы', !!edit.error, 'правка прошла');
    const r3id = await book(author, s2, day2, '15:00');
    await owner2.c.rpc('accept_booking', { p_booking_id: r3id });
    await admin.from('bookings').update({ starts_at: new Date(Date.now() - 3 * 3600e3).toISOString(), ends_at: new Date(Date.now() - 2.25 * 3600e3).toISOString() }).eq('id', r3id);
    await owner2.c.rpc('complete_booking', { p_booking_id: r3id, p_status: 'completed' });
    const nr = await author.c.rpc('create_review', { p_booking_id: r3id, p_rating: 4, p_comment: 'test' });
    check('заблокированный автор не может написать новый отзыв', /больше не можете/.test(nr.error?.message || ''), nr.error?.message || 'отзыв создан');
  } catch (e) {
    failed++;
    console.log('✗ сценарий упал:', e.message || e);
  } finally {
    for (const bid of cleanup.businesses) {
      const { data: b } = await admin.from('bookings').select('id').eq('business_id', bid);
      const ids = (b || []).map((x) => x.id);
      if (ids.length) await admin.from('notification_outbox').delete().in('booking_id', ids);
      await admin.from('bookings').delete().eq('business_id', bid);
      await admin.from('business_members').delete().eq('business_id', bid);
      await admin.rpc('admin_unlink_business', { p_business_id: bid });
      { const { error: delErr } = await admin.from('businesses').delete().eq('id', bid); if (delErr) console.error('⚠ салон не удалён при уборке:', delErr.message); }
    }
    for (const u of cleanup.users) await admin.auth.admin.deleteUser(u);
    console.log(failed ? `\nПровалено: ${failed}` : '\nВсе проверки прошли, тестовые данные удалены.');
    process.exit(failed ? 1 : 0);
  }
})();
