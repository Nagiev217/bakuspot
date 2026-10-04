// Реальные запросы каталога — заменяют src/data/salonMock.js по мере
// подключения экранов. RLS уже разрешает публичное чтение
// categories/businesses(active)/services/masters (см. 0001_init.sql).
import { supabase } from './config';

export async function listCategories() {
  const { data, error } = await supabase.from('categories').select('id, name_az, name_ru, name_en, icon, parent_id').order('id');
  if (error) throw error;
  return data;
}

// Каталог и поиск — одна серверная функция catalog_businesses (0037). Она
// отдаёт только то, что видит гость: активный, опубликованный (0024) салон с
// неистёкшей подпиской (0022) — даже admin и участникам салона, которые по RLS
// видят и неопубликованные, — и готовую min_price для «от N ₼». Раньше сюда
// тянулись все услуги каждого салона с построчной проверкой RLS — под
// нагрузкой это было в ~3.5 раза дороже (scripts/load-test.js).
export async function listBusinesses({ city, categoryId } = {}) {
  const { data, error } = await supabase.rpc('catalog_businesses', { p_category_id: categoryId || null, p_query: null });
  if (error) throw error;
  return city ? data.filter((b) => b.city === city) : data;
}

// Поиск по названию салона ИЛИ названию активной услуги (напр. "стрижка"
// находит салон, где такая услуга есть, даже если само название другое).
export async function searchBusinesses(query, { categoryId } = {}) {
  const q = query?.trim();
  if (!q) return listBusinesses({ categoryId });
  const { data, error } = await supabase.rpc('catalog_businesses', { p_category_id: categoryId || null, p_query: q });
  if (error) throw error;
  return data;
}

export async function getBusiness(businessId) {
  const { data, error } = await supabase.from('businesses').select('*').eq('id', businessId).single();
  if (error) throw error;
  return data;
}

export async function listServices(businessId) {
  const { data, error } = await supabase
    .from('services')
    .select('id, name, price, duration_min')
    .eq('business_id', businessId)
    .eq('active', true)
    .order('name');
  if (error) throw error;
  return data;
}

export async function listMasters(businessId) {
  const { data, error } = await supabase
    .from('masters')
    .select('id, name, photo_url, bio, specialty')
    .eq('business_id', businessId)
    .eq('active', true)
    .order('name');
  if (error) throw error;
  return data;
}

// ─── Страница мастера для клиента ───────────────────────────────────────

export async function getMasterPublic(masterId) {
  const { data, error } = await supabase
    .from('masters')
    .select('id, name, photo_url, bio, specialty, experience_years, business_id, active')
    .eq('id', masterId)
    .single();
  if (error) throw error;
  return data;
}

// Услуги, которые выполняет мастер (service_masters), только активные.
export async function listMasterServices(masterId) {
  const { data, error } = await supabase
    .from('service_masters')
    .select('service:services!inner(id, name, price, duration_min, active)')
    .eq('master_id', masterId)
    .eq('service.active', true);
  if (error) throw error;
  return data.map((r) => r.service).sort((a, b) => a.name.localeCompare(b.name));
}

export async function listMasterReviews(masterId) {
  const { data, error } = await supabase
    .from('reviews')
    .select('id, client_name, rating, comment, created_at')
    .eq('master_id', masterId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

// Какие мастера делают какую услугу: { [serviceId]: Set(masterId) }.
export async function listServiceMasters(businessId) {
  const { data, error } = await supabase
    .from('service_masters')
    .select('service_id, master_id, service:services!inner(business_id)')
    .eq('service.business_id', businessId);
  if (error) throw error;
  const map = {};
  for (const r of data) (map[r.service_id] ??= new Set()).add(r.master_id);
  return map;
}

// Часы работы салона по дням недели: с самого раннего начала до самого
// позднего конца среди активных мастеров. { [dow]: [startMin, endMin] }.
export async function listBusinessHours(businessId) {
  const { data, error } = await supabase
    .from('master_schedule')
    .select('day_of_week, start_min, end_min, master:masters!inner(business_id, active)')
    .eq('master.business_id', businessId)
    .eq('master.active', true);
  if (error) throw error;
  const hours = {};
  for (const r of data) {
    const h = hours[r.day_of_week];
    hours[r.day_of_week] = h ? [Math.min(h[0], r.start_min), Math.max(h[1], r.end_min)] : [r.start_min, r.end_min];
  }
  return hours;
}
