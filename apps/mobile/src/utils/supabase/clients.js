// База клиентов салона (0045, 0046). Счётчики считает сервер из bookings —
// на клиенте ничего не агрегируем, иначе цифры начнут расходиться.
//
// client_key — телефон в виде +994501112233 либо «id:<uuid>» для клиента
// без телефона. В маршрут его передаём параметром запроса, а не частью
// пути: «+» в сегменте пути пришлось бы кодировать вручную.
import { supabase } from './config';

export async function listClients({ query = null, limit = 100, offset = 0 } = {}) {
  const { data, error } = await supabase.rpc('my_clients', {
    p_query: query || null,
    p_limit: limit,
    p_offset: offset,
  });
  if (error) throw error;
  return data ?? [];
}

export async function clientsSummary() {
  const { data, error } = await supabase.rpc('my_clients_summary');
  if (error) throw error;
  return data?.[0] ?? null;
}

export async function clientHistory(clientKey, limit = 50) {
  const { data, error } = await supabase.rpc('my_client_history', {
    p_client_key: clientKey,
    p_limit: limit,
  });
  if (error) throw error;
  return data ?? [];
}

// Передаём только то, что меняем: сервер отличает null («не трогать») от
// пустой строки («очистить»).
export async function saveClient({ clientKey, note, isVip, displayName }) {
  const { error } = await supabase.rpc('my_client_save', {
    p_client_key: clientKey,
    p_note: note === undefined ? null : note,
    p_is_vip: isVip === undefined ? null : isVip,
    p_display_name: displayName === undefined ? null : displayName,
  });
  if (error) throw error;
}
