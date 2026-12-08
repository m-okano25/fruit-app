const tables = {
  sales: ["sales", "id", "deleted_sale:"],
  products: ["products", "key", "product_state:"],
  inventory: ["inventory", "key", "inventory_state:"],
  stockHistory: ["stock_history", "id", "history_state:"],
};

export function deltaStatements(db, changes) {
  if (!Array.isArray(changes) || changes.length > 50) throw new Error("変更件数が不正です");
  return changes.flatMap(change => {
    const { collection, key, data, at } = change ?? {};
    if (!Object.hasOwn(tables, collection) || typeof key !== "string" || !key || key.length > 250 ||
        !Number.isSafeInteger(at) || at < 1 || at > Date.now() + 300000 ||
        (data !== null && (!data || typeof data !== "object" || Array.isArray(data)))) {
      throw new Error("変更データの形式が不正です");
    }
    const [table, column, prefix] = tables[collection];
    const stateKey = prefix + key;
    if (data) {
      const rowKey = column === "id"
        ? String(data.id ?? "")
        : String(data[collection === "products" ? "name" : "productName"] ?? "").trim().toLowerCase();
      if (rowKey !== key) throw new Error("レコードIDが一致しません");
    }
    if (data && collection === "stockHistory") {
      return [db.prepare("INSERT OR IGNORE INTO stock_history (id, data) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sync_meta WHERE key = ? AND json_extract(value, '$.deleted') = 1)").bind(key, JSON.stringify(data), stateKey)];
    }
    if (collection === "sales" && data === null) {
      return [db.prepare("INSERT OR IGNORE INTO sync_meta (key, value) VALUES (?, '1')").bind(stateKey)];
    }
    if (collection === "sales") {
      return [db.prepare(`
        INSERT INTO sales (id, data) SELECT ?1, ?2
        WHERE NOT EXISTS (SELECT 1 FROM sync_meta WHERE key = ?3)
        ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = datetime('now')
        WHERE json_extract(excluded.data, '$.updatedAt') > COALESCE(json_extract(sales.data, '$.updatedAt'), 0)
          AND sales.data <> excluded.data
      `).bind(key, JSON.stringify({...data, updatedAt: at}), stateKey)];
    }
    // 同じ変更を送り直しても、記録済みの更新時刻と同じなら書き込まない。
    const state = JSON.stringify({at, deleted: data === null});
    const canApply = `?3 > COALESCE((SELECT json_extract(value, '$.at') FROM sync_meta WHERE key = ?4), 0)
        AND ?3 >= COALESCE((SELECT json_extract(data, '$.updatedAt') FROM ${table} WHERE ${column} = ?1), 0)`;
    const record = db.prepare(`
      INSERT INTO sync_meta (key, value) SELECT ?4, ?2 WHERE ${canApply}
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).bind(key, state, at, stateKey);
    if (data === null) {
      // Keep the underlying row for recovery. Reads hide rows with a deletion marker.
      return [record];
    }
    const save = db.prepare(`
      INSERT INTO ${table} (${column}, data) SELECT ?1, ?2 WHERE ${canApply}
      ON CONFLICT(${column}) DO UPDATE SET data = excluded.data, updated_at = datetime('now')
      WHERE ${table}.data <> excluded.data
    `).bind(key, JSON.stringify(data), at, stateKey);
    return [save, record];
  });
}
