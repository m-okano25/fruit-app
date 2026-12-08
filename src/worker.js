import { deltaStatements } from "./sync.js";

const APP_ORIGIN = "https://m-okano25.github.io";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": APP_ORIGIN,
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonResponse(body, status = 200, origin = APP_ORIGIN) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Access-Control-Allow-Origin": origin, Vary: "Origin" },
  });
}

function canonicalProductKey(value) {
  return String(value || "")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[✕×xX]\s*\d+[箱個玉ケースkgKG㎏]*/gi, "")
    .replace(/\s+/g, "")
    .replace(/[（）()【】\[\]・･]/g, "")
    .toLowerCase();
}

async function readTable(db, tableName) {
  const query = tableName === "sales"
    ? "SELECT data FROM sales WHERE NOT EXISTS (SELECT 1 FROM sync_meta WHERE key = 'deleted_sale:' || sales.id)"
    : `SELECT data FROM ${tableName}`;
  const result = await db.prepare(query).all();
  return (result.results || []).map((row) => JSON.parse(row.data));
}

async function getAllData(db) {
  const [sales, products, inventory, stockHistory, deletedProductsRow, deletedInventoryRow, deletedSales, states] = await Promise.all([
    readTable(db, "sales"),
    readTable(db, "products"),
    readTable(db, "inventory"),
    readTable(db, "stock_history"),
    db.prepare("SELECT value FROM sync_meta WHERE key = 'deleted_product_keys'").first(),
    db.prepare("SELECT value FROM sync_meta WHERE key = 'deleted_inventory_keys'").first(),
    db.prepare("SELECT substr(key, 14) AS id FROM sync_meta WHERE key GLOB 'deleted_sale:*'").all(),
    db.prepare("SELECT key, value FROM sync_meta WHERE key GLOB 'product_state:*' OR key GLOB 'inventory_state:*' OR key GLOB 'history_state:*'").all(),
  ]);

  const parseKeys = (row) => {
    try { return JSON.parse(row?.value || "[]"); } catch { return []; }
  };
  const state = new Map(states.results.map(row => [row.key, JSON.parse(row.value)]));
  const reconcile = (rows, prefix, nameOf, legacy) => {
    const deleted = new Set(legacy);
    for (const [key, value] of state) {
      if (!key.startsWith(prefix)) continue;
      const canonical = canonicalProductKey(key.slice(prefix.length));
      if (value.deleted) deleted.add(canonical);
      else deleted.delete(canonical);
    }
    return { rows: rows.filter(row => !deleted.has(canonicalProductKey(nameOf(row)))), deleted: [...deleted] };
  };
  const productState = reconcile(products, 'product_state:', row => row.name, parseKeys(deletedProductsRow));
  const inventoryState = reconcile(inventory, 'inventory_state:', row => row.productName, parseKeys(deletedInventoryRow));
  return {
    sales, products: productState.rows, inventory: inventoryState.rows,
    stockHistory: stockHistory.filter(row => !state.get('history_state:' + row.id)?.deleted),
    deletedProductKeys: productState.deleted,
    deletedInventoryKeys: inventoryState.deleted,
    deletedSaleIds: deletedSales.results.map(row => row.id),
    syncVersion: 4,
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (origin && origin !== APP_ORIGIN && origin !== "null") {
      return jsonResponse({ success: false, error: "許可されていない送信元です" }, 403);
    }
    const allowedOrigin = origin || APP_ORIGIN;
    const reply = (body, status) => jsonResponse(body, status, allowedOrigin);
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: { ...CORS_HEADERS, "Access-Control-Allow-Origin": allowedOrigin, Vary: "Origin" } });
    }

    if (!env.DB) {
      return reply({ success: false, error: "D1 DB binding is missing" }, 500);
    }

    const url = new URL(request.url);

    if (url.pathname !== "/") return reply({ success: false, error: "Not found" }, 404);
    if (!env.FRUIT_WRITE_KEY || request.headers.get("Authorization") !== `Bearer ${env.FRUIT_WRITE_KEY}`) {
      return reply({ success: false, error: "設定で同期キーを入力してください" }, 401);
    }
    try {
      if (request.method === "GET") {
        return reply(await getAllData(env.DB));
      }

      if (request.method === "POST") {
        const raw = await request.text();
        if (raw.length > 96000) return reply({ success: false, error: "送信サイズが大きすぎます" }, 413);
        let statements;
        try {
          const data = JSON.parse(raw);
          if (data.syncVersion !== 4) return reply({ success: false, error: "アプリを更新してください" }, 409);
          statements = deltaStatements(env.DB, data.changes);
        } catch {
          return reply({ success: false, error: "変更データの形式が不正です" }, 400);
        }
        const results = statements.length ? await env.DB.batch(statements) : [];
        const rowsWritten = results.reduce((total, result) => total + (result.meta?.rows_written || 0), 0);
        console.log(JSON.stringify({ event: "fruit_sync_write", rowsWritten, statements: statements.length }));
        return reply({ success: true, rowsWritten });
      }

      return reply({ success: false, error: "Method not allowed" }, 405);
    } catch (error) {
      console.error("fruit_sync_failed", String(error?.message || error));
      return reply({ success: false, error: "同期先で処理に失敗しました" }, 500);
    }
  },
};
