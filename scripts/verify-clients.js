// Проверка базы клиентов салона (миграция 0045): опознание клиента по
// телефону, счётчики из bookings, заметки владельца, права доступа.
//
// Главное, что здесь проверяется: один и тот же человек, записанный один
// раз по звонку в вольном формате и один раз самостоятельно из приложения,
// должен стать ОДНИМ клиентом, а не двумя.
'use strict';

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
  console.error('Нужны SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY в scripts/.env');
  process.exit(1);
}

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const anon = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
const STAMP = Date.now();

let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) console.log('✓', name);
  else { failed++; console.log('✗', name, detail ? '— ' + detail : ''); }
}
function denied(name, res, detail = '') {
  const err = res && typeof res === 'object' && 'error' in res ? res.error : null;
  const got = res && 'data' in res && res.data != null ? ': ' + JSON.stringify(res.data).slice(0, 80) : '';
  ok(name, !!err, detail || 'ПРОШЛО без ошибки' + got);
  return err;
}

const PHONE = '+994501112233';          // как хранится
const PHONE_TYPED = '050 111 22 33';    // как набирает владелец
const PHONE_OTHER = '+994504445566';

function nextWeekday(dow, weeks = 0) {
  const d = new Date();
  const diff = (dow + 7 - d.getUTCDay()) % 7 || 7;
  d.setUTCDate(d.getUTCDate() + diff + weeks * 7);
  return d.toISOString().slice(0, 10);
}

async function makeUser(label, phone = null) {
  const email = `verify-clients-${label}-${STAMP}@bookspot.dev`;
  const { data, error } = await admin.auth.admin.createUser({
    email, password: 'Test1234!', email_confirm: true,
    user_metadata: { name: label, lang: 'ru' },
  });
  if (error) throw error;
  if (phone) await admin.from('profiles').update({ phone }).eq('id', data.user.id);
  const client = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
  const { error: signErr } = await client.auth.signInWithPassword({ email, password: 'Test1234!' });
  if (signErr) throw signErr;
  return { uid: data.user.id, email, client };
}

async function main() {
  const owner = await makeUser('owner');
  const owner2 = await makeUser('owner2');
  // Клиент с тем же телефоном, что набирает владелец вручную.
  const walkIn = await makeUser('walkin', PHONE);
  const users = [owner.uid, owner2.uid, walkIn.uid];
  const salons = [];

  try {
    const bid = await (async () => {
      const { data, error } = await admin.rpc('admin_create_business', {
        p_owner_id: owner.uid, p_name: `Clients Verify ${STAMP}`, p_category_id: 'barber',
        p_city: 'Баку', p_district: 'Ясамал', p_address: 'ул. Тестовая 1',
        p_phone: '+994500000000', p_paid_until: null,
      });
      if (error) throw error;
      return data;
    })();
    salons.push(bid);
    await admin.from('businesses').update({ published_at: new Date().toISOString() }).eq('id', bid);

    const { data: svc } = await owner.client.from('services')
      .insert({ business_id: bid, name: 'Стрижка', price: 30, duration_min: 30 }).select().single();
    const { data: svc2 } = await owner.client.from('services')
      .insert({ business_id: bid, name: 'Борода', price: 15, duration_min: 30 }).select().single();
    const { data: mst } = await owner.client.from('masters')
      .insert({ business_id: bid, name: 'Эльвин' }).select().single();
    await owner.client.from('service_masters').insert([
      { service_id: svc.id, master_id: mst.id }, { service_id: svc2.id, master_id: mst.id },
    ]);
    await owner.client.from('master_schedule').insert(
      [1, 2, 3, 4, 5, 6, 0].map((dow) => ({ master_id: mst.id, day_of_week: dow, start_min: 540, end_min: 1200 })));

    // ─── Нормализация телефона на сервере ───────────────────────────────
    const { data: n1 } = await owner.client.rpc('normalize_phone', { p_input: PHONE_TYPED });
    ok('normalize_phone приводит «050 111 22 33» к +994501112233', n1 === PHONE, `получено ${n1}`);
    const cases = [['+994 50 111 22 33', PHONE], ['501112233', PHONE], ['0501112233', PHONE], ['994501112233', PHONE], ['мусор', null], ['', null], ['123', null]];
    let allOk = true;
    for (const [input, want] of cases) {
      const { data } = await owner.client.rpc('normalize_phone', { p_input: input });
      if (data !== want) { allOk = false; console.log(`    «${input}» → ${data}, ожидалось ${want}`); }
    }
    ok('normalize_phone разбирает все формы записи номера', allOk);

    // ─── Два визита одного человека разными путями ──────────────────────
    // 1) Ручная запись: владелец набирает телефон в вольном формате.
    const d1 = nextWeekday(2);
    const { error: mbErr } = await owner.client.rpc('create_manual_booking', {
      p_business_id: bid, p_master_id: mst.id, p_service_id: svc.id,
      p_date: d1, p_start: '10:00', p_client_name: 'Фарид', p_client_phone: PHONE_TYPED,
    });
    ok('ручная запись создана', !mbErr, mbErr?.message);
    const { data: mbRow } = await admin.from('bookings').select('client_phone')
      .eq('business_id', bid).eq('created_by', 'business').limit(1).single();
    ok('ручная запись сохранила телефон нормализованным', mbRow.client_phone === PHONE, `в базе ${mbRow.client_phone}`);

    // 2) Клиент записывается сам. Телефон create_booking берёт из профиля,
    // имя — тоже; своих параметров для них у неё нет.
    const d2 = nextWeekday(3);
    const { data: avail } = await walkIn.client.rpc('get_availability', {
      p_master_id: mst.id, p_service_id: svc2.id, p_from: d2, p_days: 7, p_lead_minutes: 60,
    });
    const freeSlot = (avail || []).find((r) => r.slot_date !== d1);
    const { data: selfBooking, error: sbErr } = await walkIn.client.rpc('create_booking', {
      p_business_id: bid, p_master_id: mst.id, p_service_id: svc2.id,
      p_date: freeSlot.slot_date, p_start: freeSlot.slot_time,
    });
    ok('клиент записался сам', !sbErr && !!selfBooking?.[0]?.id, sbErr?.message);
    // create_booking создаёт заявку (pending) — владелец её принимает,
    // и только тогда это подтверждённая запись.
    const { error: accErr } = await owner.client.rpc('accept_booking', { p_booking_id: selfBooking[0].id });
    ok('владелец принял заявку', !accErr, accErr?.message);

    // ─── Главная проверка: это один клиент ──────────────────────────────
    const { data: list, error: listErr } = await owner.client.rpc('my_clients');
    ok('my_clients доступен владельцу', !listErr, listErr?.message);
    const mine = (list || []).filter((c) => c.phone === PHONE);
    ok('один человек, записанный по звонку и из приложения, — ОДИН клиент',
      mine.length === 1, `найдено записей в базе клиентов: ${mine.length}: ${JSON.stringify(mine.map((c) => c.client_key))}`);
    ok('у клиента две будущие записи и ни одного состоявшегося визита',
      mine[0]?.upcoming === 2 && mine[0]?.visits === 0, JSON.stringify({ up: mine[0]?.upcoming, v: mine[0]?.visits }));
    ok('имя взято из последней записи', !!mine[0]?.name, JSON.stringify(mine[0]?.name));

    // ─── Счётчики после состоявшихся визитов ────────────────────────────
    const { data: allBk } = await admin.from('bookings').select('id, price, starts_at')
      .eq('business_id', bid).order('starts_at');
    // Визит нельзя завершить до его начала — сдвигаем в прошлое напрямую.
    for (const b of allBk) {
      await admin.from('bookings').update({
        starts_at: new Date(Date.now() - 86400000 * 3).toISOString(),
        ends_at: new Date(Date.now() - 86400000 * 3 + 1800000).toISOString(),
      }).eq('id', b.id);
    }
    await admin.from('bookings').update({ status: 'completed' }).eq('id', allBk[0].id);
    await admin.from('bookings').update({ status: 'no_show' }).eq('id', allBk[1].id);

    const { data: list2 } = await owner.client.rpc('my_clients');
    const c2 = (list2 || []).find((c) => c.phone === PHONE);
    ok('состоявшийся визит попал в счётчик', c2?.visits === 1, JSON.stringify(c2?.visits));
    ok('неявка попала в отдельный счётчик', c2?.no_shows === 1, JSON.stringify(c2?.no_shows));
    ok('потрачено считается только по состоявшимся визитам',
      Number(c2?.total_spent) === 30, `total_spent=${c2?.total_spent}, ожидалось 30`);
    ok('дата последнего визита заполнена', !!c2?.last_visit, JSON.stringify(c2?.last_visit));
    ok('любимый мастер определён', c2?.top_master === 'Эльвин', JSON.stringify(c2?.top_master));
    ok('любимая услуга определена', !!c2?.top_service, JSON.stringify(c2?.top_service));

    // ─── История клиента ────────────────────────────────────────────────
    const key = c2.client_key;
    const { data: hist, error: histErr } = await owner.client.rpc('my_client_history', { p_client_key: key });
    ok('история клиента отдаёт обе его записи', !histErr && hist?.length === 2, histErr?.message || JSON.stringify(hist?.length));
    ok('в истории есть услуга, мастер и цена',
      !!hist?.[0]?.service_name && !!hist[0].master_name && hist[0].price != null, JSON.stringify(hist?.[0]));
    const { data: histEmpty } = await owner.client.rpc('my_client_history', { p_client_key: 'нет-такого' });
    ok('история несуществующего клиента пуста, а не ошибка', Array.isArray(histEmpty) && histEmpty.length === 0);

    // ─── Заметки владельца ──────────────────────────────────────────────
    const { error: saveErr } = await owner.client.rpc('my_client_save', {
      p_client_key: key, p_note: 'аллергия на краску', p_is_vip: true,
    });
    ok('заметка и отметка «постоянный» сохраняются', !saveErr, saveErr?.message);
    const { data: list3 } = await owner.client.rpc('my_clients');
    const c3 = (list3 || []).find((c) => c.client_key === key);
    ok('заметка видна в списке', c3?.note === 'аллергия на краску', JSON.stringify(c3?.note));
    ok('отметка «постоянный» видна в списке', c3?.is_vip === true, JSON.stringify(c3?.is_vip));

    // Частичное обновление: меняем только заметку, отметка не должна слететь.
    await owner.client.rpc('my_client_save', { p_client_key: key, p_note: 'аллергия + не любит машинку' });
    const { data: list4 } = await owner.client.rpc('my_clients');
    const c4 = (list4 || []).find((c) => c.client_key === key);
    ok('обновление заметки не сбрасывает отметку «постоянный»',
      c4?.note === 'аллергия + не любит машинку' && c4?.is_vip === true, JSON.stringify({ note: c4?.note, vip: c4?.is_vip }));

    await owner.client.rpc('my_client_save', { p_client_key: key, p_display_name: 'Фарид Н.' });
    const { data: list5 } = await owner.client.rpc('my_clients');
    ok('своё имя клиента перекрывает имя из записи',
      (list5 || []).find((c) => c.client_key === key)?.name === 'Фарид Н.');

    denied('нельзя оставить заметку о том, кто не записывался',
      await owner.client.rpc('my_client_save', { p_client_key: PHONE_OTHER, p_note: 'левая заметка' }));
    denied('пустой ключ клиента отклонён', await owner.client.rpc('my_client_save', { p_client_key: '', p_note: 'x' }));

    // ─── Поиск ──────────────────────────────────────────────────────────
    const { data: byName } = await owner.client.rpc('my_clients', { p_query: 'Фарид' });
    ok('поиск по имени находит клиента', byName?.some((c) => c.client_key === key), JSON.stringify(byName?.length));
    const { data: byPhone } = await owner.client.rpc('my_clients', { p_query: '111 22 33' });
    ok('поиск по телефону в вольном формате находит клиента',
      byPhone?.some((c) => c.client_key === key), JSON.stringify(byPhone?.length));
    const { data: byNothing } = await owner.client.rpc('my_clients', { p_query: 'такого-нет-точно' });
    ok('поиск без совпадений возвращает пустой список',
      Array.isArray(byNothing) && byNothing.length === 0, `вернулось ${byNothing?.length}`);
    // Запрос с цифрами, которых ни у кого нет, тоже не должен ничего найти.
    const { data: byBadPhone } = await owner.client.rpc('my_clients', { p_query: '999 88 77' });
    ok('поиск по чужому номеру возвращает пустой список',
      Array.isArray(byBadPhone) && byBadPhone.length === 0, `вернулось ${byBadPhone?.length}`);
    // Имя с цифрами не должно проваливаться в ветку поиска по телефону.
    const { data: byMixed } = await owner.client.rpc('my_clients', { p_query: 'Фарид' });
    ok('поиск по имени не ломается от отсутствия цифр',
      byMixed?.some((c) => c.client_key === key), `вернулось ${byMixed?.length}`);

    // ─── Сводка ─────────────────────────────────────────────────────────
    const { data: sum, error: sumErr } = await owner.client.rpc('my_clients_summary');
    ok('сводка по базе считается', !sumErr && !!sum?.[0], sumErr?.message);
    ok('в сводке есть все пять цифр',
      sum?.[0] && ['total', 'regulars', 'new_this_month', 'lapsed', 'with_no_shows'].every((k) => sum[0][k] != null),
      JSON.stringify(sum?.[0]));
    ok('клиент с неявкой попал в сводку', sum?.[0]?.with_no_shows === 1, JSON.stringify(sum?.[0]?.with_no_shows));

    // ─── Права доступа ──────────────────────────────────────────────────
    denied('гость не получает базу клиентов', await anon.rpc('my_clients'));
    denied('гость не получает историю клиента', await anon.rpc('my_client_history', { p_client_key: key }));
    denied('клиент без салона не получает базу клиентов', await walkIn.client.rpc('my_clients'));
    denied('клиент не может оставить заметку', await walkIn.client.rpc('my_client_save', { p_client_key: key, p_note: 'взлом' }));
    denied('владелец чужого салона не получает базу клиентов', await owner2.client.rpc('my_clients'));
    denied('владелец чужого салона не читает историю клиента',
      await owner2.client.rpc('my_client_history', { p_client_key: key }));
    denied('гость не читает таблицу заметок напрямую', await anon.from('business_clients').select('note'));
    denied('клиент не читает таблицу заметок напрямую', await walkIn.client.from('business_clients').select('note'));
    denied('владелец не читает таблицу заметок напрямую', await owner.client.from('business_clients').select('note'));
    denied('владелец не пишет в таблицу заметок напрямую',
      await owner.client.from('business_clients').insert({ business_id: bid, client_key: 'x', note: 'y' }));
    denied('гость не вызывает служебную _client_bookings', await anon.rpc('_client_bookings', { p_business_id: bid }));
    denied('владелец не вызывает служебную _client_bookings', await owner.client.rpc('_client_bookings', { p_business_id: bid }));

    // Второй салон не должен видеть клиентов первого.
    const bid2 = await (async () => {
      const { data } = await admin.rpc('admin_create_business', {
        p_owner_id: owner2.uid, p_name: `Clients Verify B ${STAMP}`, p_category_id: 'barber',
        p_city: 'Баку', p_district: 'Ясамал', p_address: 'ул. Тестовая 2',
        p_phone: '+994500000001', p_paid_until: null,
      });
      return data;
    })();
    salons.push(bid2);
    const { data: list2nd } = await owner2.client.rpc('my_clients');
    ok('у нового салона база клиентов пуста', Array.isArray(list2nd) && list2nd.length === 0, JSON.stringify(list2nd?.length));
    const { data: hist2nd } = await owner2.client.rpc('my_client_history', { p_client_key: key });
    ok('чужой салон не видит историю клиента первого салона',
      Array.isArray(hist2nd) && hist2nd.length === 0, JSON.stringify(hist2nd?.length));
  } finally {
    console.log('\nУборка:');
    for (const bid of salons) {
      const { data: bk } = await admin.from('bookings').select('id').eq('business_id', bid);
      const ids = (bk || []).map((x) => x.id);
      if (ids.length) await admin.from('notification_outbox').delete().in('booking_id', ids);
      await admin.from('bookings').delete().eq('business_id', bid);
      await admin.from('business_members').delete().eq('business_id', bid);
      await admin.rpc('admin_unlink_business', { p_business_id: bid });
      const { error } = await admin.from('businesses').delete().eq('id', bid);
      if (error) console.error('  ⚠ салон не удалён:', error.message);
    }
    let left = 0;
    for (const uid of users) { const { error } = await admin.auth.admin.deleteUser(uid); if (error) left++; }
    console.log(`  удалено пользователей: ${users.length - left}/${users.length}`);
  }

  if (failed) { console.log(`\n${failed} проверок провалено.`); process.exit(1); }
  console.log('\nВсе проверки базы клиентов пройдены, тестовые данные удалены.');
}

main().catch((e) => { console.error('\nСбой:', e.message); process.exit(1); });
