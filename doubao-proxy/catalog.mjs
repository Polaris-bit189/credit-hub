/**
 * 模型目录合并视图：把各账号槽的 parseActionBarModels 结果按模型 id 合并，
 * 暴露跨槽可用性、默认标记、efforts/agentModes 并集，供 /v1/models 与 /admin/models 使用。
 * 纯函数、无 IO。
 */
export function mergeCatalog(entries) {
  const byId = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const slot = Number(entry?.slot) || 0;
    const models = Array.isArray(entry?.models) ? entry.models : [];
    for (const m of models) {
      if (!m || typeof m.id !== 'string' || m.id === '') continue;
      let item = byId.get(m.id);
      if (!item) {
        item = {
          id: m.id,
          name: typeof m.name === 'string' && m.name !== '' ? m.name : m.id,
          default_for_slots: [],
          available: true,
          efforts: [],
          defaultEffort: typeof m.defaultEffort === 'string' ? m.defaultEffort : '',
          agentModes: [],
          slots: [],
        };
        byId.set(m.id, item);
      }
      if (slot && !item.slots.includes(slot)) item.slots.push(slot);
      if (m.isDefault && slot && !item.default_for_slots.includes(slot)) item.default_for_slots.push(slot);
      if (m.available === false) item.available = false;
      for (const effort of Array.isArray(m.efforts) ? m.efforts : []) {
        if (!item.efforts.includes(effort)) item.efforts.push(effort);
      }
      if (item.defaultEffort === '' && typeof m.defaultEffort === 'string' && m.defaultEffort !== '') item.defaultEffort = m.defaultEffort;
      const mode = m.agentMode === undefined || m.agentMode === null ? '' : String(m.agentMode);
      if (mode !== '' && !item.agentModes.includes(mode)) item.agentModes.push(mode);
    }
  }
  const models = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { count: models.length, models };
}

export function modelListPayload(snapshot) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const data = models.map((m) => ({ id: m.id, object: 'model', display_name: m.name, created: 0, owned_by: 'doubao' }));
  if (data.length === 0) data.push({ id: 'auto', object: 'model', display_name: 'Auto', created: 0, owned_by: 'doubao' });
  return { object: 'list', data, has_more: false };
}
