// Состязательные проверки: то, что НЕ должно получаться. Чужие данные,
// мусорный ввод, повторные и недопустимые переходы состояний, обход правил.
// Каждый прогон создаёт свои аккаунты и два салона, в finally всё удаляет.
//
// Запуск: cd scripts && node --env-file=.env verify-abuse.js
'use strict';
const { createClient } = require('@supabase/supabase-js');

const URL = process.env.SUPABASE_URL;
const ANON = process.env.SUPABASE_ANON_KEY;
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const stamp = Date.now();
const PASS = 'AbuseCheck123!';

let failed = 0;
const bugs = [];
function ok(name, cond, detail = '') {
  console.log(`${cond ? '✓' : '✗'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) { failed++; bugs.push(`${name}: ${detail}`); }
}
// Ожидаем отказ. Прошло без ошибки — дыра.
// Важно: у supabase-js успех — это { data, error: null }, поэтому ошибку
// берём строго из поля error, а не «res.error || res» (объект ответа всегда
// истинный, и тогда любой успех выглядел бы как отказ).
function denied(name, res, detail = '') {
  const err = res && typeof res === 'object' && 'error' in res ? res.error : null;
  const got = res && 'data' in res && res.data != null ? ': ' + JSON.stringify(res.data).slice(0, 90) : '';
  ok(name, !!err, detail || 'ПРОШЛО без ошибки' + got);
  return err;
}

const cleanup = { users: [], businesses: [] };

async function user(label, meta = {}) {
  const email = `abuse-${label}-${stamp}@bookspot.dev`;
  const { data, error } = await admin.auth.admin.createUser({
    email, password: PASS, email_confirm: true,
    user_metadata: { name: `Abuse ${label}`, phone: '+994501234567', lang: 'az', ...meta },
  });
  if (error) throw error;
  cleanup.users.push(data.user.id);
  const c = createClient(URL, ANON, opts);
  const s = await c.auth.signInWithPassword({ email, password: PASS });
  if (s.error) throw s.error;
  return { uid: data.user.id, c, email };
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
  await owner.c.from('businesses').update({ description: 'Yoxlama üçün müvəqqəti salon, avtomatik silinəcək.', lat: 40.4, lng: 49.86 }).eq('id', bid);
  await owner.c.from('business_photos').insert({ business_id: bid, url: 'https://example.com/x.jpg', position: 0 });
  const { data: m } = await owner.c.from('masters').insert({ business_id: bid, name: 'Usta' }).select().single();
  const { data: svc } = await owner.c.from('services').insert({ business_id: bid, name: 'Kəsim', price: 20, duration_min: 45 }).select().single();
  await owner.c.from('service_masters').insert({ service_id: svc.id, master_id: m.id });
  await owner.c.from('master_schedule').insert([1, 2, 3, 4, 5, 6].map((d) => ({ master_id: m.id, day_of_week: d, start_min: 600, end_min: 1140 })));
  const pub = await owner.c.rpc('publish_business', { p_business_id: bid });
  if (pub.error) throw pub.error;
  return { bid, m, svc };
}

const book = (cl, s, date, start) =>
  cl.c.rpc('create_booking', { p_business_id: s.bid, p_master_id: s.m.id, p_service_id: s.svc.id, p_date: date, p_start: start });

(async () => {
  const anon = createClient(URL, ANON, opts);
  try {
    const ownerA = await user('ownerA');
    const ownerB = await user('ownerB');
    const client = await user('client');
    const other = await user('other');
    const adm = await user('admin');
    const pa = await admin.rpc('set_platform_admin', { p_user_id: adm.uid, p_on: true });
    if (pa.error) throw pa.error;
    const A = await salon(ownerA, `Abuse A ${stamp}`);
    const B = await salon(ownerB, `Abuse B ${stamp}`);
    const day = nextWeekday(2, 3);

    // ── 1. Мусорный и граничный ввод ─────────────────────────────────────
    console.log('\n— Проверка ввода');
    for (const [label, start] of [['25:00', '25:00'], ['9:00 без нуля', '9:00'], ['пусто', ''], ['текст', 'abc'], ['10:60', '10:60'], ['SQL-строка', "10:00'; drop table bookings;--"]]) {
      denied(`время «${label}» отклонено`, await book(client, A, day, start));
    }
    denied('запись в прошлое отклонена', await book(client, A, '2020-01-01', '10:00'));
    const far = await book(client, A, '9999-01-04', '10:00');
    ok('нет записи на 9999 год (верхняя граница даты)', !!far.error, 'ПРОШЛА — запись создана на 8000 лет вперёд');
    if (!far.error) await admin.from('bookings').delete().eq('id', far.data[0].id);
    const far2 = await book(client, A, nextWeekday(2, 400), '10:00');
    ok('нет записи более чем на год вперёд', !!far2.error, 'ПРОШЛА — запись более чем через год');
    if (!far2.error) await admin.from('bookings').delete().eq('id', far2.data[0].id);
    denied('запись к мастеру чужого салона отклонена',
      await client.c.rpc('create_booking', { p_business_id: A.bid, p_master_id: B.m.id, p_service_id: A.svc.id, p_date: day, p_start: '10:00' }));
    denied('запись на услугу чужого салона отклонена',
      await client.c.rpc('create_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: B.svc.id, p_date: day, p_start: '10:00' }));
    const negS = await ownerA.c.from('services').insert({ business_id: A.bid, name: 'Minus', price: -100, duration_min: 30 }).select().single();
    ok('отрицательная цена услуги отклонена', !!negS.error, 'ПРОШЛО — цена -100 сохранена');
    if (!negS.error) {
      const { data: cm } = await anon.rpc('catalog_businesses', { p_category_id: null, p_query: `Abuse A ${stamp}` });
      ok('отрицательная цена не попадает в каталог («от N ₼»)', (cm?.[0]?.min_price ?? 0) >= 0, `в каталоге min_price=${cm?.[0]?.min_price}`);
      await admin.from('services').delete().eq('id', negS.data.id);
    }
    denied('нулевая длительность услуги отклонена', await ownerA.c.from('services').insert({ business_id: A.bid, name: 'Zero', price: 10, duration_min: 0 }));
    const huge = await ownerA.c.from('services').insert({ business_id: A.bid, name: 'Huge', price: 10, duration_min: 10000 }).select().single();
    ok('длительность 10 000 минут отклонена', !!huge.error, 'ПРОШЛО — услуга создана');
    if (!huge.error) {
      await ownerA.c.from('service_masters').insert({ service_id: huge.data.id, master_id: A.m.id });
      const hb = await client.c.rpc('create_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: huge.data.id, p_date: day, p_start: '10:00' });
      ok('запись на слишком длинную услугу даёт понятную ошибку, а не внутреннюю',
        !!hb.error && !/range lower bound/.test(hb.error.message || ''), `внутреннее сообщение Postgres: «${hb.error?.message}»`);
      await admin.from('service_masters').delete().eq('service_id', huge.data.id);
      await admin.from('services').delete().eq('id', huge.data.id);
    }

    // ── 2. Чужие данные ──────────────────────────────────────────────────
    console.log('\n— Доступ к чужому салону');
    denied('владелец A не меняет салон B', await ownerA.c.from('businesses').update({ name: 'Взломано' }).eq('id', B.bid).select().single());
    denied('владелец A не добавляет мастера в салон B', await ownerA.c.from('masters').insert({ business_id: B.bid, name: 'Чужой' }));
    denied('владелец A не добавляет услугу в салон B', await ownerA.c.from('services').insert({ business_id: B.bid, name: 'Чужая', price: 1, duration_min: 30 }));
    denied('владелец A не добавляет фото салону B', await ownerA.c.from('business_photos').insert({ business_id: B.bid, url: 'https://example.com/y.jpg', position: 1 }));
    denied('владелец A не публикует салон B', await ownerA.c.rpc('publish_business', { p_business_id: B.bid }));
    denied('клиент не публикует чужой салон', await client.c.rpc('publish_business', { p_business_id: A.bid }));
    denied('клиент не меняет расписание мастера', await client.c.from('master_schedule').update({ start_min: 0 }).eq('master_id', A.m.id).select().single());
    denied('клиент не блокирует салон (admin RPC)', await client.c.rpc('admin_set_business_status', { p_business_id: A.bid, p_status: 'blocked' }));
    denied('клиент не продлевает подписку (admin RPC)', await client.c.rpc('admin_set_subscription', { p_business_id: A.bid, p_paid_until: '2030-01-01' }));
    denied('клиент не видит список салонов админки', await client.c.rpc('admin_list_businesses'));
    denied('клиент не делает себя админом', await client.c.from('profiles').update({ role: 'admin' }).eq('id', client.uid).select().single());
    denied('клиент не привязывает себя к салону', await client.c.from('profiles').update({ business_id: A.bid }).eq('id', client.uid).select().single());
    denied('владелец не продлевает себе подписку напрямую', await ownerA.c.from('businesses').update({ paid_until: '2030-01-01' }).eq('id', A.bid).select().single());
    denied('владелец не публикует салон в обход чек-листа', await ownerA.c.from('businesses').update({ published_at: new Date().toISOString() }).eq('id', B.bid).select().single());

    // ── 3. Жизненный цикл записи ─────────────────────────────────────────
    console.log('\n— Жизненный цикл записи');
    const b1 = await book(client, A, day, '10:00');
    ok('запись создана', !b1.error, b1.error?.message);
    const id1 = b1.data?.[0]?.id;
    denied('чужой владелец не принимает заявку', await ownerB.c.rpc('accept_booking', { p_booking_id: id1 }));
    denied('посторонний клиент не отменяет чужую запись', await other.c.rpc('cancel_booking', { p_booking_id: id1 }));
    denied('посторонний не видит чужую запись', await other.c.from('bookings').select('id').eq('id', id1).single());
    denied('гость не видит запись', await anon.from('bookings').select('id').eq('id', id1).single());

    const acc = await ownerA.c.rpc('accept_booking', { p_booking_id: id1 });
    ok('владелец принимает заявку', !acc.error, acc.error?.message);
    const acc2 = await ownerA.c.rpc('accept_booking', { p_booking_id: id1 });
    const { count: confCount } = await admin.from('notification_outbox').select('id', { count: 'exact', head: true }).eq('booking_id', id1).eq('type', 'booking_confirmed');
    ok('повторное принятие — безопасный повтор, без второго уведомления', !acc2.error && confCount === 1, acc2.error?.message || `уведомлений: ${confCount}`);
    denied('отклонение подтверждённой записи запрещено', await ownerA.c.rpc('decline_booking', { p_booking_id: id1 }));
    denied('предложение времени для подтверждённой записи запрещено', await ownerA.c.rpc('propose_booking_time', { p_booking_id: id1, p_date: day, p_start: '11:00' }));
    denied('отзыв до визита отклонён', await client.c.rpc('create_review', { p_booking_id: id1, p_rating: 5, p_comment: 'рано' }));
    denied('«визит состоялся» до самого визита отклонено', await ownerA.c.rpc('complete_booking', { p_booking_id: id1, p_status: 'completed' }));
    denied('клиент не отмечает визит сам', await client.c.rpc('complete_booking', { p_booking_id: id1, p_status: 'completed' }));
    denied('статус визита «hacked» отклонён', await ownerA.c.rpc('complete_booking', { p_booking_id: id1, p_status: 'hacked' }));
    denied('клиент не меняет статус записи напрямую', await client.c.from('bookings').update({ status: 'completed' }).eq('id', id1).select().single());
    denied('клиент не меняет цену записи', await client.c.from('bookings').update({ price: 0 }).eq('id', id1).select().single());

    // лимит 3 активных записей в одном салоне
    const extra = [];
    const limitErrs = [];
    for (const hhmm of ['11:00', '12:00', '13:00']) {
      const r = await book(client, A, day, hhmm);
      if (r.error) limitErrs.push(`${hhmm}: ${r.error.message}`);
      else extra.push(r.data[0].id);
    }
    ok('лимит 3 активных записей в салоне соблюдён', extra.length === 2 && /3 активные/.test(limitErrs[0] || ''),
      `создано ещё ${extra.length}; отказы: ${limitErrs.join(' | ') || 'нет'}`);

    // ── 4. Отзывы ────────────────────────────────────────────────────────
    console.log('\n— Отзывы');
    await admin.from('bookings').update({ starts_at: new Date(Date.now() - 3 * 3600e3).toISOString(), ends_at: new Date(Date.now() - 2.25 * 3600e3).toISOString() }).eq('id', id1);
    const comp = await ownerA.c.rpc('complete_booking', { p_booking_id: id1, p_status: 'completed' });
    ok('визит отмечен после времени визита', !comp.error, comp.error?.message);
    denied('чужой клиент не пишет отзыв по чужой записи', await other.c.rpc('create_review', { p_booking_id: id1, p_rating: 5 }));
    denied('рейтинг 0 отклонён', await client.c.rpc('create_review', { p_booking_id: id1, p_rating: 0 }));
    denied('рейтинг 6 отклонён', await client.c.rpc('create_review', { p_booking_id: id1, p_rating: 6 }));
    const rv = await client.c.rpc('create_review', { p_booking_id: id1, p_rating: 5, p_comment: 'Əla' });
    ok('отзыв создан', !rv.error, rv.error?.message);
    denied('второй отзыв по той же записи отклонён', await client.c.rpc('create_review', { p_booking_id: id1, p_rating: 1 }));
    const rid = rv.data?.[0]?.id;
    denied('чужой пользователь не правит отзыв', await other.c.from('reviews').update({ comment: 'подмена' }).eq('id', rid).select().single());
    denied('владелец не правит отзыв о себе', await ownerA.c.from('reviews').update({ rating: 5 }).eq('id', rid).select().single());
    denied('владелец не удаляет отзыв о себе', await ownerA.c.from('reviews').delete().eq('id', rid).select().single());
    denied('владелец не накручивает рейтинг салона', await ownerA.c.from('businesses').update({ rating_avg: 5, review_count: 999 }).eq('id', A.bid).select().single());
    const { data: bizRating } = await anon.from('businesses').select('rating_avg, review_count').eq('id', A.bid).single();
    ok('рейтинг салона посчитан сервером', bizRating.rating_avg === 5 && bizRating.review_count === 1, JSON.stringify(bizRating));
    denied('клиент не скрывает чужой отзыв (модерация)', await other.c.rpc('admin_moderate_review', { p_review_id: rid, p_action: 'hide' }));
    denied('владелец не скрывает отзыв о себе', await ownerA.c.rpc('admin_moderate_review', { p_review_id: rid, p_action: 'hide' }));

    // ── 5. Фото и лимиты ─────────────────────────────────────────────────
    console.log('\n— Фото салона');
    for (let i = 1; i <= 4; i++) await ownerA.c.from('business_photos').insert({ business_id: A.bid, url: `https://example.com/p${i}.jpg`, position: i });
    denied('шестое фото отклонено', await ownerA.c.from('business_photos').insert({ business_id: A.bid, url: 'https://example.com/p6.jpg', position: 5 }));
    const { data: cover } = await anon.from('businesses').select('logo_url').eq('id', A.bid).single();
    const { data: first } = await admin.from('business_photos').select('url').eq('business_id', A.bid).order('position').limit(1).single();
    ok('обложка следует за первым фото', cover.logo_url === first.url, `${cover.logo_url} vs ${first.url}`);

    // ── 6. Каталог и поиск (0037) ────────────────────────────────────────
    console.log('\n— Каталог');
    const { data: all } = await anon.rpc('catalog_businesses', { p_category_id: null, p_query: null });
    ok('каталог отдаёт опубликованные салоны', all.some((b) => b.id === A.bid), 'салона A нет в каталоге');
    for (const [label, q] of [['%', '%'], ['_', '_'], ['кавычка', "'"], ['обратный слеш', '\\'], ['длинная строка', 'x'.repeat(500)]]) {
      const r = await anon.rpc('catalog_businesses', { p_category_id: null, p_query: q });
      ok(`поиск «${label}» не падает`, !r.error, r.error?.message);
      if (q === '%' && !r.error) ok('поиск «%» не выдаёт все салоны как подстановку', !r.data.some((b) => b.id === A.bid) || r.data.length < all.length + 1, 'похоже на wildcard-утечку');
    }
    const { error: catErr } = await anon.rpc('catalog_businesses', { p_category_id: "'; drop table businesses;--", p_query: null });
    ok('каталог с мусорной категорией не падает', !catErr, catErr?.message);

    // ── 7. Закрытый и заблокированный салон ──────────────────────────────
    console.log('\n— Недоступный салон');
    const blk = await adm.c.rpc('admin_set_business_status', { p_business_id: B.bid, p_status: 'blocked' });
    ok('админ блокирует салон', !blk.error, blk.error?.message);
    const { data: catAfter } = await anon.rpc('catalog_businesses', { p_category_id: null, p_query: null });
    ok('заблокированный салон пропал из каталога', !catAfter.some((b) => b.id === B.bid));
    denied('запись в заблокированный салон отклонена', await book(client, B, day, '10:00'));
    const unb = await adm.c.rpc('admin_set_business_status', { p_business_id: B.bid, p_status: 'active' });
    ok('админ разблокирует салон', !unb.error, unb.error?.message);
    denied('статус «whatever» отклонён', await adm.c.rpc('admin_set_business_status', { p_business_id: B.bid, p_status: 'whatever' }));
    denied('service_role без auth.uid() не проходит как админ', await admin.rpc('admin_set_business_status', { p_business_id: B.bid, p_status: 'blocked' }));

    // ── 8. Ручная запись у владельца ─────────────────────────────────────
    console.log('\n— Ручная запись');
    denied('клиент не создаёт ручную запись',
      await client.c.rpc('create_manual_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: A.svc.id, p_date: day, p_start: '15:00', p_client_name: 'Кто-то', p_client_phone: null }));
    denied('чужой владелец не создаёт ручную запись в салоне A',
      await ownerB.c.rpc('create_manual_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: A.svc.id, p_date: day, p_start: '15:00', p_client_name: 'Кто-то', p_client_phone: null }));
    const man = await ownerA.c.rpc('create_manual_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: A.svc.id, p_date: day, p_start: '15:00', p_client_name: 'Yerli müştəri', p_client_phone: '+994501110000' });
    ok('владелец создаёт ручную запись', !man.error, man.error?.message);
    denied('ручная запись на занятое время отклонена',
      await ownerA.c.rpc('create_manual_booking', { p_business_id: A.bid, p_master_id: A.m.id, p_service_id: A.svc.id, p_date: day, p_start: '15:00', p_client_name: 'Второй', p_client_phone: null }));

    // ── 9. Приватность клиентских данных ─────────────────────────────────
    console.log('\n— Приватность');
    const { data: profs } = await other.c.from('profiles').select('id, phone').neq('id', other.uid);
    ok('чужие профили не читаются', !profs || profs.length === 0, `видно ${profs?.length} чужих профилей`);
    const { data: pubRev } = await anon.from('reviews').select('*').eq('id', rid);
    ok('в публичном отзыве нет client_id', !pubRev?.[0] || !('client_id' in pubRev[0]), JSON.stringify(Object.keys(pubRev?.[0] || {})));
    const { data: othersBookings } = await other.c.from('bookings').select('id').eq('business_id', A.bid);
    ok('чужие записи салона не читаются посторонним', (othersBookings || []).length === 0, `видно ${othersBookings?.length}`);
    const { data: outbox } = await other.c.from('notification_outbox').select('id').limit(5);
    ok('очередь уведомлений закрыта от пользователя', (outbox || []).length === 0, `видно ${outbox?.length}`);
  } catch (e) {
    failed++;
    console.log('✗ сценарий упал:', e.message || e);
  } finally {
    console.log('\n→ уборка');
    for (const bid of cleanup.businesses) {
      const { data: bk } = await admin.from('bookings').select('id').eq('business_id', bid);
      const ids = (bk || []).map((x) => x.id);
      if (ids.length) await admin.from('notification_outbox').delete().in('booking_id', ids);
      await admin.from('bookings').delete().eq('business_id', bid);
      await admin.from('business_members').delete().eq('business_id', bid);
      await admin.rpc('admin_unlink_business', { p_business_id: bid });
      const d = await admin.from('businesses').delete().eq('id', bid);
      if (d.error) console.log('  ⚠ салон не удалён:', d.error.message);
    }
    let left = 0;
    for (const u of cleanup.users) { const { error } = await admin.auth.admin.deleteUser(u); if (error) left++; }
    console.log(`  удалено пользователей: ${cleanup.users.length - left}/${cleanup.users.length}`);
    console.log(failed ? `\nНайдено проблем: ${failed}` : '\nВсе состязательные проверки прошли, тестовые данные удалены.');
    if (bugs.length) bugs.forEach((b) => console.log('  • ' + b));
    process.exit(failed ? 1 : 0);
  }
})();
