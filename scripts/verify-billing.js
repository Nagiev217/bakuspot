// Проверка подписки салонов (миграции 0041-0043): прайс, журнал платежей,
// пробный период, арифметика продления, права доступа и неизменяемость
// журнала. Всё через реальный JWT, где это возможно: service_role не имеет
// auth.uid(), поэтому админ создаётся настоящим пользователем через
// set_platform_admin.
//
// Проверки льготного периода и напоминаний появятся здесь после 0044
// (этап 2) — сейчас их нет сознательно.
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
  else { failed++; console.log('✗', name, detail ? '—' + ' ' + detail : ''); }
}
// Ждём ошибку. Без явной проверки на наличие error успешный ответ
// принимался бы за отказ — на этом уже обжигались в verify-abuse.
function denied(name, res, detail = '') {
  const err = res && typeof res === 'object' && 'error' in res ? res.error : null;
  const got = res && 'data' in res && res.data != null ? ': ' + JSON.stringify(res.data).slice(0, 80) : '';
  ok(name, !!err, detail || 'ПРОШЛО без ошибки' + got);
  return err;
}

const bakuToday = () => new Date(Date.now() + 4 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function makeUser(label) {
  const email = `verify-bill-${label}-${STAMP}@bookspot.dev`;
  const { data, error } = await admin.auth.admin.createUser({
    email, password: 'Test1234!', email_confirm: true,
    user_metadata: { name: label, lang: 'ru' },
  });
  if (error) throw error;
  const client = createClient(SUPABASE_URL, ANON_KEY, { auth: { persistSession: false } });
  const { error: signErr } = await client.auth.signInWithPassword({ email, password: 'Test1234!' });
  if (signErr) throw signErr;
  return { uid: data.user.id, email, client };
}

async function makeSalon(ownerUid, name, paidUntil = null, trialDays = undefined) {
  const params = {
    p_owner_id: ownerUid, p_name: name, p_category_id: 'barber',
    p_city: 'Баку', p_district: 'Ясамал', p_address: 'ул. Тестовая 1',
    p_phone: '+994500000000', p_paid_until: paidUntil,
  };
  if (trialDays !== undefined) params.p_trial_days = trialDays;
  const { data, error } = await admin.rpc('admin_create_business', params);
  if (error) throw error;
  return data;
}

async function main() {
  const adminUser = await makeUser('admin');
  const owner = await makeUser('owner');
  const owner2 = await makeUser('owner2');
  const client = await makeUser('client');
  const users = [adminUser.uid, owner.uid, owner2.uid, client.uid];
  const salons = [];

  try {
    await admin.rpc('set_platform_admin', { p_user_id: adminUser.uid, p_on: true });
    const A = adminUser.client;

    // ─── Пробный период ──────────────────────────────────────────────────
    const today = bakuToday();
    const bid = await makeSalon(owner.uid, `Billing Trial ${STAMP}`);
    salons.push(bid);

    const { data: biz } = await admin.from('businesses').select('paid_until').eq('id', bid).single();
    ok('новый салон получает пробные 30 дней', biz.paid_until === addDays(today, 30), `paid_until=${biz.paid_until}, ожидалось ${addDays(today, 30)}`);

    const { data: trialRows } = await admin.from('business_payments').select('kind, amount, months, period_start, period_end').eq('business_id', bid);
    ok('пробный период записан строкой kind=trial с нулевой суммой',
      trialRows.length === 1 && trialRows[0].kind === 'trial' && Number(trialRows[0].amount) === 0,
      JSON.stringify(trialRows));

    const { data: sub1 } = await owner.client.rpc('my_subscription');
    ok('владелец видит состояние trial и остаток дней',
      sub1?.[0]?.state === 'trial' && sub1[0].is_trial === true && sub1[0].days_left === 30,
      JSON.stringify(sub1));

    // Демо-салоны и скрипты опираются на NULL = бессрочно: p_trial_days: 0
    // должен оставить дату пустой.
    const bidNoTrial = await makeSalon(owner2.uid, `Billing NoTrial ${STAMP}`, null, 0);
    salons.push(bidNoTrial);
    const { data: biz0 } = await admin.from('businesses').select('paid_until').eq('id', bidNoTrial).single();
    ok('p_trial_days: 0 оставляет бессрочное размещение (NULL)', biz0.paid_until === null, `paid_until=${biz0.paid_until}`);
    const { data: sub0 } = await owner2.client.rpc('my_subscription');
    ok('бессрочный салон в состоянии unlimited', sub0?.[0]?.state === 'unlimited', JSON.stringify(sub0));

    // ─── Арифметика продления ────────────────────────────────────────────
    const trialEnd = addDays(today, 30);
    const { data: pay1, error: pay1Err } = await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m' });
    ok('admin_add_payment принимает платёж по тарифу', !pay1Err && !!pay1?.[0]?.payment_id, pay1Err?.message);
    ok('предоплаченные дни не сгорают: период начинается с конца пробного',
      pay1?.[0]?.period_from === trialEnd, `period_from=${pay1?.[0]?.period_from}, ожидалось ${trialEnd}`);
    ok('продление сдвинуло дату дальше конца пробного периода',
      pay1?.[0]?.new_paid_until > trialEnd, JSON.stringify(pay1?.[0]));

    const { data: bizAfter } = await admin.from('businesses').select('paid_until').eq('id', bid).single();
    ok('businesses.paid_until обновлён тем же значением',
      bizAfter.paid_until === pay1?.[0]?.new_paid_until, `${bizAfter.paid_until} vs ${pay1?.[0]?.new_paid_until}`);

    const { data: planRow } = await admin.from('subscription_plans').select('price').eq('id', 'standard_1m').single();
    const { data: payRows } = await admin.from('business_payments').select('kind, amount, months, plan_id').eq('business_id', bid).eq('kind', 'subscription');
    ok('сумма платежа взята из тарифа и скопирована в журнал',
      payRows.length === 1 && Number(payRows[0].amount) === Number(planRow.price) && payRows[0].months === 1,
      JSON.stringify(payRows));

    const { data: sub2 } = await owner.client.rpc('my_subscription');
    ok('после оплаты салон перестаёт быть пробным', sub2?.[0]?.state === 'active' && sub2[0].is_trial === false, JSON.stringify(sub2));

    // Истёкшая подписка не продлевается «в прошлое».
    const past = addDays(today, -10);
    await A.rpc('admin_set_subscription', { p_business_id: bidNoTrial, p_paid_until: past });
    const { data: pay2 } = await A.rpc('admin_add_payment', { p_business_id: bidNoTrial, p_plan_id: 'standard_3m' });
    ok('истёкшая подписка продлевается от сегодня, а не от прошлой даты',
      pay2?.[0]?.period_from === today, `period_from=${pay2?.[0]?.period_from}, сегодня ${today}`);

    // Коррекция даты оставляет след в журнале.
    const { data: adjRows } = await admin.from('business_payments').select('kind, note, recorded_by').eq('business_id', bidNoTrial).eq('kind', 'adjustment');
    ok('admin_set_subscription пишет строку adjustment с автором',
      adjRows.length === 1 && adjRows[0].recorded_by === adminUser.uid && /→/.test(adjRows[0].note ?? ''),
      JSON.stringify(adjRows));

    // Защита от двойного зачисления по одной транзакции банка.
    const ref = `ref-${STAMP}`;
    const { error: refErr1 } = await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m', p_provider: 'kapital', p_provider_ref: ref });
    ok('платёж с provider_ref проходит первый раз', !refErr1, refErr1?.message);
    const beforeDup = (await admin.from('businesses').select('paid_until').eq('id', bid).single()).data.paid_until;
    denied('повторный provider_ref отклонён',
      await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m', p_provider: 'kapital', p_provider_ref: ref }));
    const afterDup = (await admin.from('businesses').select('paid_until').eq('id', bid).single()).data.paid_until;
    ok('отклонённый повтор не сдвинул дату размещения', beforeDup === afterDup, `${beforeDup} → ${afterDup}`);

    // Валидация входа.
    denied('отрицательная сумма отклонена', await A.rpc('admin_add_payment', { p_business_id: bid, p_amount: -5, p_months: 1 }));
    denied('неизвестный способ оплаты отклонён', await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m', p_method: 'bitcoin' }));
    denied('платёж без срока и тарифа отклонён', await A.rpc('admin_add_payment', { p_business_id: bid, p_amount: 49 }));
    denied('несуществующий тариф отклонён', await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'no_such_plan' }));
    denied('несуществующий салон отклонён', await A.rpc('admin_add_payment', { p_business_id: '00000000-0000-0000-0000-000000000000', p_plan_id: 'standard_1m' }));

    // pending не двигает дату.
    const beforePending = (await admin.from('businesses').select('paid_until').eq('id', bid).single()).data.paid_until;
    const { error: pendErr } = await A.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m', p_status: 'pending' });
    ok('платёж в ожидании создаётся', !pendErr, pendErr?.message);
    const afterPending = (await admin.from('businesses').select('paid_until').eq('id', bid).single()).data.paid_until;
    ok('платёж в статусе pending не продлевает размещение', beforePending === afterPending, `${beforePending} → ${afterPending}`);

    // ─── Защита от самостоятельного продления ───────────────────────────
    // Та же проверка, что в verify-admin: подтверждает, что
    // _apply_payment вернул GUC на место и не оставил защиту снятой.
    denied('владелец не может сам продлить подписку',
      await owner.client.from('businesses').update({ paid_until: addDays(today, 365) }).eq('id', bid));

    // ─── Неизменяемость журнала ─────────────────────────────────────────
    // Конкретная строка, а не «первая попавшаяся»: без order by Postgres
    // мог вернуть любую, в том числе платёж в ожидании.
    const { data: payRow } = await admin.from('business_payments')
      .select('id').eq('business_id', bid).eq('kind', 'subscription').eq('status', 'paid')
      .order('paid_at', { ascending: true }).limit(1).single();
    const payId = payRow.id;
    denied('сумму платежа нельзя переписать даже под service_role',
      await admin.from('business_payments').update({ amount: 999 }).eq('id', payId));
    denied('дату платежа нельзя переписать',
      await admin.from('business_payments').update({ period_end: addDays(today, 900) }).eq('id', payId));
    denied('строку платежа нельзя удалить',
      await admin.from('business_payments').delete().eq('id', payId));

    const { error: refundErr } = await A.rpc('admin_refund_payment', { p_payment_id: payId, p_note: 'тест возврата' });
    ok('возврат оформляется и меняет только статус', !refundErr, refundErr?.message);
    const { data: refunded } = await admin.from('business_payments').select('status, refunded_at, amount').eq('id', payId).single();
    ok('возвращённый платёж помечен, сумма сохранена',
      refunded.status === 'refunded' && !!refunded.refunded_at && Number(refunded.amount) === Number(planRow.price),
      JSON.stringify(refunded));
    denied('повторный возврат того же платежа отклонён', await A.rpc('admin_refund_payment', { p_payment_id: payId }));

    // Нельзя вернуть деньги, которые ещё не получены.
    const { data: pendRow } = await admin.from('business_payments')
      .select('id').eq('business_id', bid).eq('status', 'pending').limit(1).single();
    denied('возврат по платежу в ожидании отклонён', await A.rpc('admin_refund_payment', { p_payment_id: pendRow.id }));
    denied('возврат несуществующего платежа отклонён',
      await A.rpc('admin_refund_payment', { p_payment_id: '00000000-0000-0000-0000-000000000000' }));

    // ─── Прайс закрыт от клиента и гостя (Apple 3.1.1) ──────────────────
    denied('гость не читает прайс напрямую', await anon.from('subscription_plans').select('price'));
    denied('клиент не читает прайс напрямую', await client.client.from('subscription_plans').select('price'));
    denied('гость не читает журнал платежей', await anon.from('business_payments').select('amount'));
    denied('клиент не читает журнал платежей', await client.client.from('business_payments').select('amount'));
    denied('владелец не читает журнал платежей напрямую', await owner.client.from('business_payments').select('amount'));
    denied('клиент без салона не получает прайс через my_plans', await client.client.rpc('my_plans'));

    // ─── Что видит владелец ─────────────────────────────────────────────
    const { data: myPlans, error: myPlansErr } = await owner.client.rpc('my_plans');
    ok('владелец видит все четыре тарифа с ценами',
      !myPlansErr && myPlans?.length === 4 && myPlans.every((p) => Number(p.price) > 0),
      myPlansErr?.message || JSON.stringify(myPlans));

    const { data: myPays } = await owner.client.rpc('my_payments');
    ok('владелец видит свои платежи, включая пробный период',
      myPays?.length >= 2 && myPays.some((p) => p.kind === 'trial'), JSON.stringify(myPays?.map((p) => p.kind)));
    ok('в истории владельца нет коррекций даты (это служебные строки)',
      !myPays?.some((p) => p.kind === 'adjustment'), JSON.stringify(myPays?.map((p) => p.kind)));

    const { data: myPays2 } = await owner2.client.rpc('my_payments');
    ok('владелец не видит платежи чужого салона',
      !myPays2?.some((p) => myPays.some((q) => q.id === p.id)), 'пересечение историй двух салонов');
    const { data: sub2nd } = await owner2.client.rpc('my_subscription');
    ok('my_subscription отдаёт только свой салон',
      sub2nd?.length === 1 && sub2nd[0].business_id === bidNoTrial, JSON.stringify(sub2nd));

    // ─── Админские функции закрыты от обычных пользователей ─────────────
    denied('клиент не вызывает admin_add_payment', await client.client.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_1m' }));
    denied('клиент не вызывает admin_list_payments', await client.client.rpc('admin_list_payments'));
    denied('клиент не вызывает admin_list_plans', await client.client.rpc('admin_list_plans'));
    denied('клиент не вызывает admin_revenue_summary', await client.client.rpc('admin_revenue_summary'));
    denied('клиент не вызывает admin_refund_payment', await client.client.rpc('admin_refund_payment', { p_payment_id: payId }));
    denied('владелец салона не вызывает admin_add_payment на своём салоне',
      await owner.client.rpc('admin_add_payment', { p_business_id: bid, p_plan_id: 'standard_12m' }));
    denied('гость не вызывает admin_list_payments', await anon.rpc('admin_list_payments'));
    denied('гость не вызывает my_subscription', await anon.rpc('my_subscription'));

    // ─── Что видит админ ────────────────────────────────────────────────
    const { data: list, error: listErr } = await A.rpc('admin_list_businesses');
    const row = list?.find((b) => b.id === bid);
    const row0 = list?.find((b) => b.id === bidNoTrial);
    ok('admin_list_businesses отдаёт платёжные поля', !listErr && !!row, listErr?.message);
    ok('признак пробного периода снят после оплаты', row?.is_trial === false, JSON.stringify(row?.is_trial));
    ok('в списке посчитаны сумма и число платежей',
      Number(row?.paid_total) > 0 && row?.payments_count >= 1, `paid_total=${row?.paid_total}, count=${row?.payments_count}`);
    ok('в списке видно платежи в ожидании', row?.pending_payments === 1, `pending=${row?.pending_payments}`);
    ok('бессрочный салон не помечен пробным', row0?.is_trial === false, JSON.stringify(row0?.is_trial));

    const { data: adminPlans } = await A.rpc('admin_list_plans');
    ok('admin_list_plans отдаёт прайс', adminPlans?.length === 4, JSON.stringify(adminPlans?.length));

    const { data: ledger, error: ledgerErr } = await A.rpc('admin_list_payments', { p_business_id: bid });
    ok('admin_list_payments фильтрует по салону и называет автора',
      !ledgerErr && ledger?.length >= 3 && ledger.every((p) => p.business_id === bid)
        && ledger.some((p) => p.recorded_by_name != null),
      ledgerErr?.message || JSON.stringify(ledger?.length));
    ok('журнал отсортирован от новых к старым',
      !!ledger && ledger.every((p, i) => i === 0 || ledger[i - 1].paid_at >= p.paid_at), 'порядок paid_at нарушен');

    const { data: rev, error: revErr } = await A.rpc('admin_revenue_summary', { p_months: 12 });
    ok('admin_revenue_summary отдаёт сплошной ряд из 12 месяцев',
      !revErr && rev?.length === 12, revErr?.message || JSON.stringify(rev?.length));
    ok('месяцы идут от свежих к старым',
      !!rev && rev.every((r, i) => i === 0 || rev[i - 1].month > r.month), 'порядок месяцев нарушен');
    ok('пустые месяцы возвращаются нулями, а не пропускаются',
      !!rev && rev.every((r) => r.amount !== null && r.payments_count !== null), JSON.stringify(rev?.slice(-1)));

    // Выручка текущего месяца должна покрывать наши платежи: возврат сумму
    // не уменьшает (деньги получены), пробный период и коррекции — нулевые.
    const month = today.slice(0, 7) + '-01';
    const mine = (ledger || []).filter((p) => p.status !== 'pending' && Number(p.amount) > 0)
      .reduce((s, p) => s + Number(p.amount), 0);
    const curr = rev?.find((r) => r.month === month);
    ok('выручка текущего месяца не меньше суммы наших платежей',
      !!curr && Number(curr.amount) >= mine, `в отчёте ${curr?.amount}, наши платежи ${mine}`);
    ok('разбивка по способам оплаты заполнена',
      !!curr && typeof curr.by_method === 'object' && Object.keys(curr.by_method).length > 0, JSON.stringify(curr?.by_method));

    // Трайл и коррекция не должны попадать в выручку: их суммы нулевые.
    const zeroKinds = (ledger || []).filter((p) => p.kind !== 'subscription');
    ok('пробный период и коррекции несут нулевую сумму',
      zeroKinds.every((p) => Number(p.amount) === 0), JSON.stringify(zeroKinds.map((p) => [p.kind, p.amount])));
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
  console.log('\nВсе проверки подписки пройдены, тестовые данные удалены.');
}

main().catch((e) => { console.error('\nСбой:', e.message); process.exit(1); });
