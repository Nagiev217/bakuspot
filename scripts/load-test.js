// Нагрузочный тест: N клиентов одновременно делают то же, что приложение —
// каталог, поиск, карточка салона, свободные слоты, запись — и все разом
// бьются за слоты одного салона. Проверяет скорость (p50/p95/p99), ошибки и
// главное — что база не допускает двойных записей на одно время к мастеру.
// Временный салон, владелец и клиенты удаляются в finally.
//
// Запуск: cd scripts && node --env-file=.env load-test.js [N=400]
'use strict';
const { createClient } = require('@supabase/supabase-js');

const URL = process.env.SUPABASE_URL;
const ANON = process.env.SUPABASE_ANON_KEY;
const N = Number(process.argv[2] || 400);
const admin = createClient(URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const stamp = Date.now();
const PASS = 'LoadTest123!';
const notes = [];
const note = (s) => { notes.push(s); console.log('  ⚠', s); };
const log = (s) => console.log(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── метрики ─────────────────────────────────────────────────────────────
const stats = {};
async function timed(op, fn) {
  const t = performance.now();
  let res, err;
  try { res = await fn(); if (res && res.error) err = res.error; } catch (e) { err = e; }
  const ms = performance.now() - t;
  const s = (stats[op] ||= { ms: [], errors: {} });
  s.ms.push(ms);
  if (err) { const k = (err.message || String(err)).slice(0, 70); s.errors[k] = (s.errors[k] || 0) + 1; }
  return { res, err, ms };
}
function pct(a, p) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; }
function report(title) {
  log(`\n${title}`);
  log('  операция                  запросов   p50    p95    p99    max   ошибок');
  for (const [op, s] of Object.entries(stats)) {
    const e = Object.values(s.errors).reduce((a, b) => a + b, 0);
    const f = (v) => String(Math.round(v)).padStart(6);
    log(`  ${op.padEnd(24)} ${String(s.ms.length).padStart(7)} ${f(pct(s.ms, 50))} ${f(pct(s.ms, 95))} ${f(pct(s.ms, 99))} ${f(Math.max(...s.ms))} ${String(e).padStart(7)}`);
    for (const [k, v] of Object.entries(s.errors)) log(`      ${v}× ${k}`);
  }
  for (const k of Object.keys(stats)) delete stats[k];
}
// ограниченный параллелизм (как пул соединений клиентов)
async function pool(items, size, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
function nextWeekday(dow, minDays) {
  const d = new Date(Date.now() + minDays * 86400e3);
  while (d.getUTCDay() !== dow) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

(async () => {
  const cleanup = { users: [], businessId: null };
  const t0 = Date.now();
  try {
    // ── 0. временный салон ─────────────────────────────────────────────
    log(`Нагрузочный тест: ${N} клиентов`);
    log('→ создаю временный салон (4 мастера, 2 услуги, пн–сб 10:00–19:00)');
    const { data: ou, error: oe } = await admin.auth.admin.createUser({ email: `load-owner-${stamp}@bookspot.dev`, password: PASS, email_confirm: true, user_metadata: { name: 'Load Owner', lang: 'az' } });
    if (oe) throw oe;
    cleanup.users.push(ou.user.id);
    const owner = createClient(URL, ANON, opts);
    { const { error } = await owner.auth.signInWithPassword({ email: `load-owner-${stamp}@bookspot.dev`, password: PASS }); if (error) throw error; }
    const { data: bid, error: be } = await admin.rpc('admin_create_business', {
      p_owner_id: ou.user.id, p_name: `LoadTest ${stamp}`, p_category_id: 'barber', p_city: 'Bakı',
      p_district: 'Nəsimi', p_address: null, p_phone: '+994500000000', p_paid_until: null,
    });
    if (be) throw be;
    cleanup.businessId = bid;
    await owner.from('businesses').update({ description: 'Yük testi üçün müvəqqəti salon — avtomatik silinəcək.', lat: 40.4, lng: 49.86 }).eq('id', bid);
    await owner.from('business_photos').insert({ business_id: bid, url: 'https://example.com/x.jpg', position: 0 });
    const { data: masters } = await owner.from('masters').insert(['A', 'B', 'C', 'D'].map((n) => ({ business_id: bid, name: 'Usta ' + n }))).select();
    const { data: services } = await owner.from('services').insert([{ business_id: bid, name: 'LoadTest kəsim', price: 20, duration_min: 45 }, { business_id: bid, name: 'LoadTest saqqal', price: 15, duration_min: 30 }]).select();
    await owner.from('service_masters').insert(services.flatMap((s) => masters.map((m) => ({ service_id: s.id, master_id: m.id }))));
    await owner.from('master_schedule').insert(masters.flatMap((m) => [1, 2, 3, 4, 5, 6].map((d) => ({ master_id: m.id, day_of_week: d, start_min: 600, end_min: 1140 }))));
    const pub = await owner.rpc('publish_business', { p_business_id: bid });
    if (pub.error) throw pub.error;

    // ── 1. клиенты ─────────────────────────────────────────────────────
    log(`→ создаю ${N} клиентов и вхожу каждым (как вход в приложении)`);
    let t = Date.now();
    const created = await pool([...Array(N).keys()], 20, async (i) => {
      const email = `load-${stamp}-${i}@bookspot.dev`;
      const r = await timed('auth: создание', () => admin.auth.admin.createUser({ email, password: PASS, email_confirm: true, user_metadata: { name: `Müştəri ${i}`, phone: '+99450' + String(1000000 + i), lang: 'az' } }));
      if (r.err) return null;
      cleanup.users.push(r.res.data.user.id);
      return { i, email, uid: r.res.data.user.id };
    });
    const users = [];
    let limited = 0;
    await pool(created.filter(Boolean), 25, async (u) => {
      const c = createClient(URL, ANON, opts);
      for (let attempt = 0; attempt < 8; attempt++) {
        const r = await timed('auth: вход', () => c.auth.signInWithPassword({ email: u.email, password: PASS }));
        if (!r.err) { users.push({ ...u, c }); return; }
        if (/rate|429|too many/i.test(r.err.message || '')) { limited++; await sleep(2000 * (attempt + 1)); continue; }
        return;
      }
    });
    log(`  готово за ${((Date.now() - t) / 1000).toFixed(1)} с: вошли ${users.length}/${N}${limited ? `, упирались в лимит входа ${limited} раз` : ''}`);
    if (users.length < N) note(`вошли не все клиенты: ${users.length}/${N}`);
    report('Регистрация и вход');

    // ── 2. просмотр: все одновременно ──────────────────────────────────
    const day = nextWeekday(2, 3); // вторник не раньше чем через 3 дня
    log(`\n→ ${users.length} клиентов одновременно: каталог, поиск, карточка салона, слоты на неделю (дата записи ${day})`);
    t = Date.now();
    await Promise.all(users.map(async (u) => {
      const c = u.c;
      await timed('каталог', () => c.rpc('catalog_businesses', { p_category_id: null, p_query: null }));
      await timed('поиск', () => c.rpc('catalog_businesses', { p_category_id: null, p_query: 'load' }));
      await timed('карточка салона', () => c.from('businesses').select('*').eq('id', bid).single());
      await timed('услуги салона', () => c.from('services').select('id, name, price, duration_min').eq('business_id', bid).eq('active', true).order('name'));
      const m = masters[u.i % masters.length];
      await timed('слоты (7 дней)', () => c.rpc('get_availability', { p_master_id: m.id, p_service_id: services[0].id, p_from: day, p_days: 7 }));
    }));
    log(`  ${(users.length * 5)} запросов за ${((Date.now() - t) / 1000).toFixed(1)} с`);
    report('Просмотр');

    // ── 3. гонка за слоты: все записываются в одну секунду ─────────────
    log(`\n→ гонка: ${users.length} клиентов одновременно записываются на ${day} (популярные утренние слоты)`);
    const avail = {};
    for (const m of masters) {
      const { data } = await admin.rpc('get_availability', { p_master_id: m.id, p_service_id: services[0].id, p_from: day, p_days: 1 });
      avail[m.id] = (data || []).map((s) => s.slot_time);
    }
    const misfit = [];
    t = Date.now();
    const results = await Promise.all(users.map((u) => {
      const m = masters[u.i % masters.length];
      const slots = avail[m.id];
      const slot = slots[(u.i * 7) % Math.min(12, slots.length)]; // все целятся в первые 12 слотов → много пересечений
      return timed('create_booking', () => u.c.rpc('create_booking', { p_business_id: bid, p_master_id: m.id, p_service_id: services[0].id, p_date: day, p_start: slot }))
        .then((r) => {
          if (r.err && /не работает/.test(r.err.message || '')) misfit.push(`${m.name} ${slot} (${slots.length} слотов: ${slots[0]}…${slots[slots.length - 1]})`);
          return { u, ok: !r.err, id: r.res?.data?.[0]?.id };
        });
    }));
    const ok = results.filter((r) => r.ok);
    log(`  за ${((Date.now() - t) / 1000).toFixed(1)} с: записалось ${ok.length}, отказ ${results.length - ok.length}`);
    if (misfit.length) { log('  «мастер не работает» для слотов из get_availability:'); [...new Set(misfit)].slice(0, 12).forEach((x) => log('    ' + x)); }
    report('Гонка за слоты');

    // проверка целостности: ни у одного мастера нет пересекающихся активных записей
    const { data: rows } = await admin.from('bookings').select('id, master_id, starts_at, ends_at, status').eq('business_id', bid).in('status', ['pending', 'proposed', 'confirmed']);
    let overlaps = 0;
    for (const m of masters) {
      const list = rows.filter((r) => r.master_id === m.id).sort((a, b) => a.starts_at.localeCompare(b.starts_at));
      for (let k = 1; k < list.length; k++) if (list[k].starts_at < list[k - 1].ends_at) overlaps++;
    }
    log(`  активных записей в базе: ${rows.length}, пересечений у мастеров: ${overlaps}`);
    if (overlaps) note(`ДВОЙНЫЕ ЗАПИСИ: ${overlaps} пересечений при одновременной записи`);
    if (rows.length !== ok.length) note(`успешных ответов ${ok.length}, а записей в базе ${rows.length}`);

    // ── 4. владелец разбирает заявки, клиенты смотрят «Мои записи» ──────
    log(`\n→ владелец принимает ${ok.length} заявок, параллельно все клиенты обновляют «Мои записи»`);
    t = Date.now();
    await Promise.all([
      timed('владелец: заявки', () => owner.from('bookings').select('id, status, starts_at, client_name, client_phone, service_name, masters(name)').eq('business_id', bid).in('status', ['pending', 'proposed']).gt('starts_at', new Date().toISOString()).order('expires_at')),
      pool(ok, 10, (r) => timed('accept_booking', () => owner.rpc('accept_booking', { p_booking_id: r.id }))),
      Promise.all(users.map((u) => timed('мои записи', () => u.c.from('bookings').select('id, business_id, master_id, service_id, service_name, price, starts_at, ends_at, status, requested_starts_at, expires_at, cancel_reason, masters(name), businesses(name, city, district, address, lat, lng), reviews(id, rating)').order('starts_at', { ascending: false })))),
    ]);
    log(`  за ${((Date.now() - t) / 1000).toFixed(1)} с`);
    const { count: confirmed } = await admin.from('bookings').select('id', { count: 'exact', head: true }).eq('business_id', bid).eq('status', 'confirmed');
    log(`  подтверждено: ${confirmed}/${ok.length}`);
    if (confirmed !== ok.length) note(`подтверждено ${confirmed} из ${ok.length}`);
    const { count: outbox } = await admin.from('notification_outbox').select('id', { count: 'exact', head: true }).in('booking_id', ok.map((r) => r.id));
    log(`  уведомлений в очереди по этим записям: ${outbox}`);
    report('Разбор заявок');

    // ── 5. отмены: половина клиентов отменяет одновременно ─────────────
    const cancelers = ok.filter((_, k) => k % 2 === 0);
    log(`\n→ ${cancelers.length} клиентов одновременно отменяют подтверждённые записи`);
    await Promise.all(cancelers.map((r) => timed('cancel_booking', () => r.u.c.rpc('cancel_booking', { p_booking_id: r.id }))));
    report('Отмены');
  } catch (e) {
    note('сценарий упал: ' + (e.message || e));
  } finally {
    log('\n→ уборка');
    if (cleanup.businessId) {
      const { data: bks } = await admin.from('bookings').select('id').eq('business_id', cleanup.businessId);
      const ids = (bks || []).map((b) => b.id);
      for (let k = 0; k < ids.length; k += 200) await admin.from('notification_outbox').delete().in('booking_id', ids.slice(k, k + 200));
      await admin.from('bookings').delete().eq('business_id', cleanup.businessId);
      await admin.from('business_members').delete().eq('business_id', cleanup.businessId);
      await admin.rpc('admin_unlink_business', { p_business_id: cleanup.businessId });
      const { error } = await admin.from('businesses').delete().eq('id', cleanup.businessId);
      if (error) note('салон не удалился: ' + error.message);
    }
    let failed = 0;
    await pool(cleanup.users, 20, async (uid) => { const { error } = await admin.auth.admin.deleteUser(uid); if (error) failed++; });
    log(`  удалено пользователей: ${cleanup.users.length - failed}/${cleanup.users.length}`);
    if (failed) note(`не удалились ${failed} тестовых пользователей`);
    log(`\nВсего: ${((Date.now() - t0) / 1000).toFixed(0)} с. Замечаний: ${notes.length}`);
    notes.forEach((n) => log('  • ' + n));
  }
})();
