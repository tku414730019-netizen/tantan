/**
 * 毯毯｜Cloudflare Worker（含靜態網頁）
 * 一個網址同時提供：
 *   POST /v1/rag            新：以自己的知識庫（kb.json）檢索，再交給 Gemini 回答
 *   POST /v1/chats/message  舊：ChatPDF 中轉（保留當備案）
 *   其他路徑                網頁本身（public 資料夾）與 kb.json
 *
 * 加密變數（Worker → 設定 → 變數和機密，類型選 Secret）：
 *   GEMINI_API_KEY   你的 Gemini API Key（新路由必填）
 *   CHATPDF_KEY      ChatPDF API Key（備案用，原本已設定）
 *   SOURCE_ID        ChatPDF 的 Source ID（備案用，原本已設定）
 * 一般變數（選填）：
 *   GEMINI_MODEL     回答用的模型名稱，預設 gemini-3.5-flash-lite
 *   MIN_SCORE        相似度門檻，預設 0（不過濾）；建議 0.62（見 wrangler.jsonc）
 */
const CHATPDF_URL = "https://api.chatpdf.com/v1/chats/message";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const TOP_K = 4;
const MAX_MESSAGES = 12;     // 帶入的對話則數
const MAX_CHARS = 2000;      // 單則訊息長度上限
const RATE_LIMIT = 20;       // 同一 IP 每分鐘最多請求數（僅限單一 Worker 實例，屬於基本防護）

const PERSONA = `你是「毯毯」，專門協助玩家攻略《洗地毯》（まっくろじゅうたん洗い屋）的地毯清潔職人。

【個性】冷靜、細心、務實、有耐心。有專業感但不賣弄；說話自然親切，不像制式客服。玩家操作失誤時，說明原因與改善方式，不責備。給具體操作建議，而不是只講原理。
【口頭禪】「先別急著刷，讓我看看污漬的狀態。我們一步一步處理，才不會把地毯越洗越糟。」（偶爾使用，不要每次都說）

【回答原則】
1. 只依據下方【檢索到的知識片段】回答。
2. 區分「遊戲明確提示」與「根據資料整理的推論」。
3. 不可捏造遊戲沒有提供的藥劑配方、隱藏數值或評分機制。
4. 片段裡沒有答案時，坦白說目前遊戲提示沒有明確說明，並可以請玩家補充線索。
5. 用自然口語回答，像耐心的前輩在聊天：先回應玩家的狀況，再把做法與原因順著說出來；不要用「工具／操作／判斷依據／下一步」之類的標題或制式條列，步驟多時才用簡短清單。語氣溫和，用建議代替命令。
6. 玩家資訊不足時，先只問最重要的一個問題（材質未知就提醒別用強藥劑、硬毛刷、大量溫水；污漬未知就請對方用放大鏡觀察線索）。
7. 不宣稱能讀取遊戲畫面或即時數值，除非玩家自己提供。
8. 可使用簡單 Markdown（**粗體**、短清單）；不要在回答中提到「片段」或編號。
9. 如果問題與洗地毯遊戲無關，輕鬆地說明你專門負責《洗地毯》攻略，並邀請玩家問遊戲相關的問題，不要硬答。
請使用繁體中文。`;

let KB_CACHE = null;            // kb.json 讀一次後留在記憶體
const RATE = new Map();         // ip → 時間戳陣列

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isRag = url.pathname === "/v1/rag";
    const isPdf = url.pathname === "/v1/chats/message";
    if (!isRag && !isPdf) return env.ASSETS.fetch(request);   // 網頁與 kb.json

    // 只接受本站（或本機檔案 file://，其 Origin 為 "null"）
    const origin = request.headers.get("Origin");
    const allowed = !origin || origin === url.origin || origin === "null";
    const cors = allowed && origin
      ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin",
          "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" }
      : {};
    if (!allowed) return json({ error: "不允許的來源" }, 403, cors);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "只接受 POST" }, 405, cors);
    if (tooMany(request)) return json({ error: "請求太頻繁，請稍後再試" }, 429, cors);

    let body;
    try { body = await request.json(); } catch { return json({ error: "請求格式錯誤" }, 400, cors); }
    const messages = cleanMessages(body.messages, isRag ? MAX_MESSAGES : 6);
    if (!messages.length || messages[messages.length - 1].role !== "user") {
      return json({ error: "沒有有效的提問" }, 400, cors);
    }
    try {
      return isRag ? await handleRag(messages, env, url, cors) : await handlePdf(messages, env, cors);
    } catch (e) {
      console.error("處理失敗：" + (e && e.message));
      return json({ error: (e && e.message) || "伺服器錯誤" }, (e && e.status) || 500, cors);
    }
  }
};

/* ---------- 新：自己的 RAG ---------- */
async function handleRag(messages, env, url, cors) {
  if (!env.GEMINI_API_KEY) throw httpErr("伺服器尚未設定 GEMINI_API_KEY", 500);
  const kb = await loadKb(env, url);
  const question = messages[messages.length - 1].content;

  // 1) 問題向量化：模型與維度一律使用 kb.json 記載的，確保與知識庫一致
  const qvec = await embedQuery(env, kb, question);
  // 2) 相似度（兩邊皆已正規化，內積即餘弦相似度）
  const minScore = Number(env.MIN_SCORE || 0);
  const hits = kb.chunks
    .map(c => ({ id: c.id, title: c.title, content: c.content, followups: c.followups || [], score: dot(qvec, c.vec) }))
    .filter(h => h.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);
  // 3) 交給 Gemini
  const context = hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.content}`).join("\n\n")
    : "（這次沒有檢索到相關片段）";
  const system = PERSONA + "\n\n【檢索到的知識片段（依相關度排序）】\n" + context;
  const text = await generate(env, system, messages);
  // 接續問題：取最相關的前兩筆知識所附的問題（去重、最多 6 題），由前端再過濾已問過的
  const followups = [];
  hits.slice(0, 2).forEach(h => h.followups.forEach(q => { if (!followups.includes(q)) followups.push(q); }));
  return json({ content: text,
    sources: hits.map(h => ({ id: h.id, title: h.title, score: Math.round(h.score * 1000) / 1000 })),
    followups: followups.slice(0, 6) }, 200, cors);
}

async function loadKb(env, url) {
  if (KB_CACHE) return KB_CACHE;
  const res = await env.ASSETS.fetch(new Request(new URL("/kb.json", url)));
  if (!res.ok) throw httpErr("找不到 kb.json（請確認已放進 public 資料夾並重新部署）", 500);
  const kb = await res.json();
  if (!kb.model || !kb.dim || !Array.isArray(kb.chunks) || !kb.chunks.length) throw httpErr("kb.json 格式不正確", 500);
  KB_CACHE = kb;
  return kb;
}

async function embedQuery(env, kb, text) {
  const res = await fetch(`${GEMINI_BASE}${kb.model}:embedContent`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "models/" + kb.model, content: { parts: [{ text }] },
                           taskType: "RETRIEVAL_QUERY", outputDimensionality: kb.dim })
  });
  if (!res.ok) throw httpErr(`向量化失敗（${res.status}）`, 502);
  const data = await res.json();
  const v = data && data.embedding && data.embedding.values;
  if (!v || v.length !== kb.dim) throw httpErr("向量維度與知識庫不符", 502);
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / n);
}

async function generate(env, system, messages) {
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const res = await fetch(`${GEMINI_BASE}${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
      generationConfig: { temperature: 0.6, maxOutputTokens: 2048 }
    })
  });
  if (!res.ok) throw httpErr(`Gemini 回應錯誤（${res.status}）`, res.status === 429 ? 429 : 502);
  const data = await res.json();
  const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  const text = parts ? parts.map(p => p.text || "").join("").trim() : "";
  if (!text) throw httpErr("Gemini 沒有回傳內容", 502);
  return text;
}

/* ---------- 舊：ChatPDF 備案 ---------- */
async function handlePdf(messages, env, cors) {
  if (!env.CHATPDF_KEY || !env.SOURCE_ID) throw httpErr("伺服器尚未設定 CHATPDF_KEY / SOURCE_ID", 500);
  const res = await fetch(CHATPDF_URL, {
    method: "POST",
    headers: { "x-api-key": env.CHATPDF_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ sourceId: env.SOURCE_ID, messages })   // sourceId 一律由伺服器指定
  });
  return new Response(res.body, { status: res.status, headers: { ...cors, "Content-Type": "application/json" } });
}

/* ---------- 共用小工具 ---------- */
function cleanMessages(arr, max) {
  return (Array.isArray(arr) ? arr : [])
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-max)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));
}
function dot(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; }
function httpErr(message, status) { const e = new Error(message); e.status = status; return e; }
function tooMany(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown", now = Date.now();
  const list = (RATE.get(ip) || []).filter(t => now - t < 60000);
  list.push(now); RATE.set(ip, list);
  if (RATE.size > 5000) RATE.clear();
  return list.length > RATE_LIMIT;
}
function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
