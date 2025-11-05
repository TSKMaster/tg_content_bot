import dotenv from "dotenv";
dotenv.config();

import { Bot, InlineKeyboard, session, Context } from "grammy";
import type { SessionFlavor } from "grammy";
import { createClient } from "@supabase/supabase-js";

// ===== sanity-check =====
if (!process.env.BOT_TOKEN) throw new Error("Missing BOT_TOKEN in .env");
if (!process.env.SUPABASE_URL) throw new Error("Missing SUPABASE_URL in .env");
if (!process.env.SUPABASE_SERVICE_ROLE) throw new Error("Missing SUPABASE_SERVICE_ROLE in .env");

// ===== Supabase (service role; позже перейдём на RLS+anon) =====
const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE!);

// ===== utils =====
const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const themeMapHuman: Record<string, string> = {
  news_media: "Новости и СМИ",
  finance_business: "Финансы, экономика, бизнес",
  tech_it: "Технологии и IT",
  humor_entertainment: "Юмор и развлечения",
  hobby_selfdev: "Хобби и саморазвитие",
  health_fitness: "Здоровье, спорт, фитнес",
  family_relationships: "Семья, дети и отношения",
  education_learning: "Образование и обучение",
  common: "Другое",
};
const humanizeTheme = (code: string) => themeMapHuman[code] ?? code;

const tones = [
  { code: "official", label: "Официальный" },
  { code: "friendly", label: "Дружелюбный" },
  { code: "humor", label: "Юмористический" },
  { code: "expert", label: "Экспертный" },
];

// ===== sessions =====
type Sess = {
  step?:
    | "waiting_project_name"
    | "waiting_project_theme"
    | "waiting_project_theme_custom"
    | "newpost_select_project"
    | "newpost_wait_prompt"
    | "newpost_wait_tone"
    | "newpost_select_idea";
  projectName?: string;

  // данные для нового поста
  np_projectId?: string;
  np_projectName?: string;
  np_projectTheme?: string;
  np_prompt?: string;
  np_ideas?: string[];
};

// user cache in state (из middleware)
type MyState = { me?: { id: string; tg_user_id: number; username: string | null } };
type MyContext = Context & SessionFlavor<Sess> & { state: MyState };

// ===== bot =====
const bot = new Bot<MyContext>(process.env.BOT_TOKEN!);
bot.use(session<Sess, MyContext>({ initial: () => ({}) }));

// ===== MAIN MENU KB =====
const MAIN_MENU = new InlineKeyboard()
  .text("➕ Создать проект", "btn_newproject").row()
  .text("📂 Мои проекты", "btn_myprojects").row()
  .text("🔗 Привязать канал", "btn_linkchannel").row()
  .text("✍️ Создать пост", "btn_newpost").row()
  .text("📃 Мои посты", "btn_myposts").row()
  .text("💳 Тарифы", "btn_tariffs");

// ===== middleware: грузим пользователя 1 раз =====
bot.use(async (ctx, next) => {
  if (!ctx.from) return next();
  if (ctx.state.me) return next();

  try {
    const { data, error } = await db
      .from("tg_users")
      .select("*")
      .eq("tg_user_id", ctx.from.id)
      .single();

    if (data) {
      ctx.state.me = data as any;
    } else {
      if (!error || error.code === "PGRST116") {
        const ins = await db
          .from("tg_users")
          .insert({ tg_user_id: ctx.from.id, username: ctx.from.username ?? null })
          .select()
          .single();
        if (!ins.error && ins.data) ctx.state.me = ins.data as any;
      }
    }
  } catch {
    // молча падаем в next, чтобы не ронять бота из-за БД
  }

  await next();
});

// ===== safe helper =====
async function safe<T>(fn: () => Promise<T>, fallback: T) {
  try { return await fn(); } catch { return fallback; }
}

// ===== ideas/posts via n8n =====
const n8nHeaders: Record<string, string> = {
  "content-type": "application/json",
  ...(process.env.N8N_API_KEY ? { "x-api-key": process.env.N8N_API_KEY } : {}),
};

async function generatePostIdeasViaN8N(payload: { projectName: string; theme: string }): Promise<string[]> {
  const url = process.env.N8N_IDEAS_URL;
  if (!url) {
    return [
      `5 трендов по теме «${payload.projectName}»`,
      `Кейс: как использовать ${payload.theme} на практике`,
      `Мифы и факты (${payload.theme})`,
      `Чек-лист на неделю`,
      `Ошибки новичков и как их избежать`,
    ];
  }
  const res = await fetch(url, { method: "POST", headers: n8nHeaders, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`n8n ideas error: ${res.status}`);
  const data = (await res.json()) as { ideas: string[] };
  return (data.ideas || []).slice(0, 5);
}

async function generatePostViaN8N(payload: {
  projectName: string;
  theme: string;
  tone: string;
  prompt: string;
}): Promise<{ text: string; image_url?: string | null }> {
  const url = process.env.N8N_GENERATE_URL;
  if (!url) {
    const text =
      `🔧 Мок-пост\n` +
      `Проект: ${payload.projectName}\nТема: ${humanizeTheme(payload.theme)}\nТон: ${payload.tone}\n\n` +
      `Идея/тезисы: ${payload.prompt}\n\n` +
      `Здесь будет сгенерированный текст.`;
    return { text, image_url: null };
  }
  const res = await fetch(url, { method: "POST", headers: n8nHeaders, body: JSON.stringify(payload) });
  if (!res.ok) throw new Error(`n8n error: ${res.status}`);
  const data = (await res.json()) as { text: string; image_url?: string | null };
  return { text: data.text, image_url: data.image_url ?? null };
}

// ===== DB helpers =====
async function listUserProjects(userId: string) {
  return safe(async () => {
    const { data } = await db
      .from("tg_projects")
      .select("id,name,theme")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    return data ?? [];
  }, []);
}

async function getProject(projectId: string) {
  const { data, error } = await db
    .from("tg_projects")
    .select("id,name,theme")
    .eq("id", projectId)
    .single();
  if (error || !data) throw new Error("Проект не найден");
  return data;
}

async function getDefaultChannel(projectId: string) {
  return safe(async () => {
    const { data } = await db
      .from("tg_channels")
      .select("id, tg_chat_id, title")
      .eq("project_id", projectId)
      .order("is_default", { ascending: false })
      .limit(1);
    return data && data[0] ? data[0] : null;
  }, null);
}

async function insertPost(projectId: string, text: string, image_url?: string | null) {
  const { data, error } = await db
    .from("tg_posts")
    .insert({ project_id: projectId, text, image_url: image_url ?? null, status: "generated" })
    .select("id")
    .single();
  if (error || !data) throw error || new Error("Не удалось сохранить пост");
  return data.id as string;
}

async function deletePost(postId: string) {
  await db.from("tg_posts").delete().eq("id", postId);
}

async function listPosts(projectId: string, limit = 5) {
  return safe(async () => {
    const { data } = await db
      .from("tg_posts")
      .select("id, text, image_url, status, created_at")
      .eq("project_id", projectId)
      .order("created_at", { ascending: false })
      .limit(limit);
    return data ?? [];
  }, []);
}

// ===== pending_channel_links (вместо in-memory Map) =====
function genCode(len = 8) {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < len; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
}

async function createPendingLink(userId: string, projectId: string) {
  const code = genCode();
  const { error } = await db.from("pending_channel_links").insert({ code, user_id: userId, project_id: projectId });
  if (error) throw error;
  return code;
}

async function getPendingLink(code: string) {
  const { data, error } = await db
    .from("pending_channel_links")
    .select("user_id, project_id, is_used, expires_at")
    .eq("code", code)
    .single();

  if (error || !data) return null;
  if (data.is_used) return null;
  if (new Date(data.expires_at) < new Date()) return null;
  return data as { user_id: string; project_id: string };
}

async function usePendingLink(code: string) {
  await db.from("pending_channel_links").update({ is_used: true }).eq("code", code);
}

// ===== Telegram send helpers (лимиты) =====
const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
function truncate(s: string, n: number) { return s.length > n ? s.slice(0, n - 1) + "…" : s; }

async function sendPostToChannel(chatId: number, text: string, image?: string | null) {
  if (image) {
    await bot.api.sendPhoto(chatId, image, { caption: truncate(text, MAX_CAPTION) });
  } else {
    if (text.length <= MAX_TEXT) return bot.api.sendMessage(chatId, text);
    // если текст длиннее — бьём на части
    let i = 0;
    while (i < text.length) {
      const chunk = text.slice(i, i + MAX_TEXT);
      await bot.api.sendMessage(chatId, chunk);
      i += MAX_TEXT;
    }
  }
}

// ===== карточка проекта =====
async function sendProjectCard(ctx: MyContext, p: { id: string; name: string; theme: string }) {
  const kb = new InlineKeyboard()
    .text("✍️ Пост", `act_np_${p.id}`)
    .text("💡 Идеи", `act_ideas_${p.id}`)
    .row()
    .text("🔗 Канал", `act_link_${p.id}`)
    .text("🗑 Удалить", `delete_proj_${p.id}`);

  await ctx.reply(
    `📌 <b>${escapeHtml(p.name)}</b>\n` +
      `Тема: ${escapeHtml(humanizeTheme(p.theme))}\n` +
      `Платформа: TG`,
    { parse_mode: "HTML", reply_markup: kb }
  );
}

// ===== MAIN MENU =====
bot.command("start", async (ctx) => {
  await ctx.reply("Привет! Что делаем?", { reply_markup: MAIN_MENU });
});

// =======================
//  PROJECTS: create/list/delete + actions
// =======================
bot.callbackQuery("btn_newproject", async (ctx) => {
  ctx.session.step = "waiting_project_name";
  delete ctx.session.projectName;
  await ctx.answerCallbackQuery();
  await ctx.reply("Как назовём новый проект?", { reply_markup: new InlineKeyboard().text("🔙 Отмена", "flow:cancel") });
});

bot.on("message:text", async (ctx) => {
  const s = ctx.session;
  if (!s.step) return;

  // имя проекта
  if (s.step === "waiting_project_name") {
    const name = ctx.message.text.trim();
    if (!name) return ctx.reply("Название пустое. Введи нормальное:");
    s.projectName = name;
    s.step = "waiting_project_theme";

    const kb = new InlineKeyboard()
      .text("Новости и СМИ", "theme_news").row()
      .text("Финансы, экономика, бизнес", "theme_fin").row()
      .text("Технологии и IT", "theme_it").row()
      .text("Юмор и развлечения", "theme_fun").row()
      .text("Хобби и саморазвитие", "theme_hobby").row()
      .text("Здоровье, спорт, фитнес", "theme_health").row()
      .text("Семья, дети и отношения", "theme_family").row()
      .text("Образование и обучение", "theme_edu").row()
      .text("Свой вариант", "theme_other").row()
      .text("🔙 Отмена", "flow:cancel");

    return ctx.reply(`Название: <b>${escapeHtml(name)}</b>\nВыбери тематику:`, {
      parse_mode: "HTML", reply_markup: kb
    });
  }

  // кастомная тема проекта
  if (s.step === "waiting_project_theme_custom") {
    const theme = ctx.message.text.trim();
    if (!theme) return ctx.reply("Пусто. Введи тематику текстом:");
    try {
      const me = ctx.state.me!;
      const ins = await db
        .from("tg_projects")
        .insert({ user_id: me.id, name: s.projectName!, platforms: ["tg"], theme })
        .select("id,name,theme")
        .single();
      if (ins.error || !ins.data) throw ins.error || new Error("Не удалось создать проект");

      await ctx.reply(
        `✅ Проект <b>${escapeHtml(ins.data.name)}</b> создан.\nТема: ${escapeHtml(theme)}`,
        { parse_mode: "HTML" }
      );
      await sendProjectCard(ctx, ins.data);

      // следующее действие
      const nextKb = new InlineKeyboard()
        .text("✍️ Пост", `act_np_${ins.data.id}`)
        .text("💡 Идеи", `act_ideas_${ins.data.id}`)
        .row()
        .text("📂 Мои проекты", "btn_myprojects")
        .text("🏠 Меню", "go_home");
      await ctx.reply("Что дальше?", { reply_markup: nextKb });
    } catch (e: any) {
      await ctx.reply("Ошибка создания проекта. Попробуй ещё раз.");
    } finally {
      delete s.step; delete s.projectName;
    }
    return;
  }

  // ===== NEW POST: ввод тезисов =====
  if (s.step === "newpost_wait_prompt") {
    const prompt = ctx.message.text.trim();
    if (!prompt) return ctx.reply("Пусто. Опиши хотя бы одним предложением, о чём пост.");
    s.np_prompt = prompt;
    s.step = "newpost_wait_tone";

    const kb = new InlineKeyboard();
    for (const t of tones) kb.text(t.label, `tone_${t.code}`).row();
    kb.text("🔙 Отмена", "flow:cancel");

    return ctx.reply("Выбери тон поста:", { reply_markup: kb });
  }
});

// выбор темы проекта (готовые варианты) + карточка после создания
bot.on("callback_query:data", async (ctx, next) => {
  const s = ctx.session;
  const d = ctx.callbackQuery.data;

  if (d === "flow:cancel") {
    ctx.session = {};
    await ctx.answerCallbackQuery();
    return ctx.reply("Ок, отменил. Что дальше?", { reply_markup: MAIN_MENU });
  }

  if (s.step !== "waiting_project_theme") return next();

  if (d === "theme_other") {
    s.step = "waiting_project_theme_custom";
    await ctx.answerCallbackQuery();
    return ctx.editMessageText(
      `Название: <b>${escapeHtml(s.projectName || "")}</b>\nВведи тематику проекта текстом:`,
      { parse_mode: "HTML" }
    );
  }

  const map: Record<string, string> = {
    theme_news: "news_media",
    theme_fin: "finance_business",
    theme_it: "tech_it",
    theme_fun: "humor_entertainment",
    theme_hobby: "hobby_selfdev",
    theme_health: "health_fitness",
    theme_family: "family_relationships",
    theme_edu: "education_learning",
  };
  const theme = map[d] ?? "common";

  try {
    const me = ctx.state.me!;
    const ins = await db
      .from("tg_projects")
      .insert({ user_id: me.id, name: s.projectName!, platforms: ["tg"], theme })
      .select("id,name,theme")
      .single();
    if (ins.error || !ins.data) throw ins.error || new Error("Не удалось создать проект");

    await ctx.editMessageText(
      `✅ Проект <b>${escapeHtml(ins.data.name)}</b> создан.\nТема: ${escapeHtml(humanizeTheme(ins.data.theme))}`,
      { parse_mode: "HTML" }
    );
    await sendProjectCard(ctx, ins.data);

    const nextKb = new InlineKeyboard()
      .text("✍️ Пост", `act_np_${ins.data.id}`)
      .text("💡 Идеи", `act_ideas_${ins.data.id}`)
      .row()
      .text("📂 Мои проекты", "btn_myprojects")
      .text("🏠 Меню", "go_home");
    await ctx.reply("Что дальше?", { reply_markup: nextKb });

  } catch {
    await ctx.reply("Ошибка создания проекта. Попробуй ещё раз.");
  } finally {
    delete s.step; delete s.projectName;
    await ctx.answerCallbackQuery();
  }
});

// список проектов — карточками
bot.callbackQuery("btn_myprojects", async (ctx) => {
  await ctx.answerCallbackQuery();
  const me = ctx.state.me!;
  const projects = await listUserProjects(me.id);

  if (projects.length === 0) {
    return ctx.reply("У тебя пока нет проектов.\nНажми «Создать проект».", { reply_markup: MAIN_MENU });
  }
  for (const p of projects) await sendProjectCard(ctx, p);
});

// удаление проекта
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("delete_proj_")) return next();
  const id = d.replace("delete_proj_", "");
  const { error } = await db.from("tg_projects").delete().eq("id", id);
  await ctx.answerCallbackQuery();
  if (error) return ctx.reply("Ошибка удаления проекта");
  return ctx.reply("✅ Проект удалён");
});

// =======================
//  БЫСТРЫЕ ДЕЙСТВИЯ С КАРТОЧКИ ПРОЕКТА
// =======================

// ✍️ Пост — сразу сценарий для выбранного проекта
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("act_np_")) return next();

  await ctx.answerCallbackQuery();
  try {
    const p = await getProject(d.replace("act_np_", ""));
    ctx.session.np_projectId = p.id;
    ctx.session.np_projectName = p.name;
    ctx.session.np_projectTheme = p.theme;

    ctx.session.step = "newpost_wait_prompt";
    return ctx.reply(
      `О чём пост? Напиши тезисы или тему.\nПроект: <b>${escapeHtml(p.name)}</b>\nТема проекта: ${escapeHtml(humanizeTheme(p.theme))}`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🔙 Отмена", "flow:cancel") }
    );
  } catch {
    return ctx.reply("Проект не найден.");
  }
});

// 💡 Идеи — генерим 5 штук
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("act_ideas_")) return next();

  await ctx.answerCallbackQuery();
  try {
    const p = await getProject(d.replace("act_ideas_", ""));
    const ideas = await generatePostIdeasViaN8N({ projectName: p.name, theme: p.theme || "common" });

    ctx.session.np_projectId = p.id;
    ctx.session.np_projectName = p.name;
    ctx.session.np_projectTheme = p.theme;
    ctx.session.np_ideas = ideas;
    ctx.session.step = "newpost_select_idea";

    const kb = new InlineKeyboard();
    ideas.forEach((idea, i) => kb.text(`Идея ${i + 1}`, `np_idea_${i}`).row());
    kb.text("Свой вариант", "np_idea_custom").row().text("🔙 Отмена", "flow:cancel");

    const list = ideas.map((it, i) => `<b>${i + 1}.</b> ${escapeHtml(it)}`).join("\n\n");
    return ctx.reply(
      `Вот идеи для «${escapeHtml(p.name)}»:\n\n${list}\n\nВыбери кнопку или жми «Свой вариант».`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  } catch {
    return ctx.reply("Не удалось сгенерировать идеи.");
  }
});

// 🔗 Канал — выдаём код (через БД)
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("act_link_")) return next();

  await ctx.answerCallbackQuery();
  const projectId = d.replace("act_link_", "");
  const me = ctx.state.me!;
  try {
    const code = await createPendingLink(me.id, projectId);
    return ctx.reply(
      "Делаем так:\n" +
        "1) Добавь этого бота админом в свой канал\n" +
        "2) В самом канале отправь сообщение с этим кодом:\n\n" +
        `<code>${code}</code>\n\n` +
        "Можно просто текстом, можно `/link " + code + "`.",
      { parse_mode: "HTML" }
    );
  } catch {
    return ctx.reply("Не удалось создать код привязки. Попробуй позже.");
  }
});

// =======================
//  LINK CHANNEL (из меню)
// =======================
bot.callbackQuery("btn_linkchannel", async (ctx) => {
  await ctx.answerCallbackQuery();
  const me = ctx.state.me!;
  const projects = await listUserProjects(me.id);
  if (projects.length === 0) return ctx.reply("Сначала создай проект: «➕ Создать проект»", { reply_markup: MAIN_MENU });

  const kb = new InlineKeyboard();
  for (const p of projects) kb.text(p.name, `linkproj_${p.id}`).row();
  kb.text("🔙 Отмена", "flow:cancel");
  await ctx.reply("К какому проекту привязываем канал?", { reply_markup: kb });
});

bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("linkproj_")) return next();

  const projectId = d.replace("linkproj_", "");
  const me = ctx.state.me!;
  await ctx.answerCallbackQuery();

  try {
    const code = await createPendingLink(me.id, projectId);
    return ctx.reply(
      "Делаем так:\n" +
        "1) Добавь этого бота админом в свой канал\n" +
        "2) В самом канале отправь сообщение с этим кодом:\n\n" +
        `<code>${code}</code>\n\n` +
        "Можно просто текстом, можно `/link " + code + "`.",
      { parse_mode: "HTML" }
    );
  } catch {
    return ctx.reply("Не удалось создать код привязки. Попробуй позже.");
  }
});

// ловим сообщения в каналах, проверяем код в БД
bot.on("channel_post", async (ctx) => {
  const text = ctx.channelPost?.text || ctx.channelPost?.caption || "";
  if (!text) return;

  const m = text.match(/[A-Z0-9]{4,12}/g);
  if (!m) return;

  for (const candidate of m) {
    const link = await getPendingLink(candidate);
    if (!link) continue;

    try {
      const chat = ctx.channelPost!.chat;
      // у Telegram это number (может быть отрицательным для каналов)
      const chatId = (chat.id as unknown) as number;
      const title = (chat as any).title || "Без названия";

      const existing = await safe(async () => {
        const { data } = await db.from("tg_channels").select("id").eq("project_id", link.project_id).limit(1);
        return data ?? [];
      }, []);

      const isDefault = existing.length === 0;

      const { error } = await db.from("tg_channels").insert({
        project_id: link.project_id,
        tg_chat_id: chatId,
        title,
        is_default: isDefault,
      });
      if (error) throw error;

      await ctx.reply("✅ Канал привязан к проекту.");
      // опционально: уведомить автора (мы не знаем его tg_id тут, но знаем user_id проекта — отдельная рассылка не обязательна)
      await usePendingLink(candidate);
      break;
    } catch {
      await ctx.reply("⚠️ Ошибка привязки канала.");
    }
  }
});

// =======================
//  NEW POST (меню, идеи, генерация, публикация)
// =======================
bot.callbackQuery("btn_newpost", async (ctx) => {
  await ctx.answerCallbackQuery();
  const me = ctx.state.me!;
  const projects = await listUserProjects(me.id);
  if (projects.length === 0) return ctx.reply("Сначала создай проект.", { reply_markup: MAIN_MENU });

  const kb = new InlineKeyboard();
  for (const p of projects) kb.text(p.name, `np_proj_${p.id}`).row();
  kb.text("🔙 Отмена", "flow:cancel");

  ctx.session.step = "newpost_select_project";
  await ctx.reply("Выбери проект для поста:", { reply_markup: kb });
});

bot.on("callback_query:data", async (ctx, next) => {
  const s = ctx.session;
  const d = ctx.callbackQuery.data;

  // выбор проекта
  if (s.step === "newpost_select_project" && d.startsWith("np_proj_")) {
    const projectId = d.replace("np_proj_", "");
    const p = await getProject(projectId);
    await ctx.answerCallbackQuery();

    s.np_projectId = p.id; s.np_projectName = p.name; s.np_projectTheme = p.theme;

    const kb = new InlineKeyboard()
      .text("💡 Предложить темы", `np_ideas_${p.id}`)
      .text("✍️ Писать сразу", `np_write_${p.id}`).row()
      .text("🔙 Отмена", "flow:cancel");

    return ctx.reply(
      `Проект: <b>${escapeHtml(p.name)}</b>\nТема: ${escapeHtml(humanizeTheme(p.theme))}\nЧто делаем?`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }

  // идеи
  if (d.startsWith("np_ideas_")) {
    await ctx.answerCallbackQuery();
    const p = await getProject(d.replace("np_ideas_", ""));

    const ideas = await generatePostIdeasViaN8N({ projectName: p.name, theme: p.theme || "common" });
    s.np_projectId = p.id; s.np_projectName = p.name; s.np_projectTheme = p.theme; s.np_ideas = ideas; s.step = "newpost_select_idea";

    const kb = new InlineKeyboard();
    ideas.forEach((idea, i) => kb.text(`Идея ${i + 1}`, `np_idea_${i}`).row());
    kb.text("Свой вариант", "np_idea_custom").row().text("🔙 Отмена", "flow:cancel");

    const list = ideas.map((it, i) => `<b>${i + 1}.</b> ${escapeHtml(it)}`).join("\n\n");
    return ctx.reply(
      `Вот идеи для «${escapeHtml(p.name)}»:\n\n${list}\n\nВыбери кнопку или жми «Свой вариант».`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }

  // писать сразу
  if (d.startsWith("np_write_")) {
    await ctx.answerCallbackQuery();
    const p = await getProject(d.replace("np_write_", ""));
    s.np_projectId = p.id; s.np_projectName = p.name; s.np_projectTheme = p.theme;
    s.step = "newpost_wait_prompt";
    return ctx.reply(
      `О чём пост? Напиши тезисы или тему.\nПроект: <b>${escapeHtml(p.name)}</b>\nТема проекта: ${escapeHtml(humanizeTheme(p.theme))}`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🔙 Отмена", "flow:cancel") }
    );
  }

  // выбор одной из идей
  if (s.step === "newpost_select_idea" && d.startsWith("np_idea_")) {
    await ctx.answerCallbackQuery();
    if (!s.np_ideas || s.np_ideas.length === 0) {
      s.step = "newpost_wait_prompt";
      return ctx.reply("Список идей пуст. Напиши тему вручную.");
    }
    const idx = Number(d.replace("np_idea_", ""));
    const idea = s.np_ideas[idx];
    if (!idea) {
      s.step = "newpost_wait_prompt";
      return ctx.reply("Идея не найдена. Напиши тему вручную.");
    }
    s.np_prompt = idea;
    s.step = "newpost_wait_tone";

    const kb = new InlineKeyboard();
    for (const t of tones) kb.text(t.label, `tone_${t.code}`).row();
    kb.text("🔙 Отмена", "flow:cancel");

    return ctx.reply(
      `Выбрана идея:\n\n<b>${escapeHtml(idea)}</b>\n\nТеперь выбери тон поста:`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }

  // «Свой вариант» вместо идей
  if (s.step === "newpost_select_idea" && d === "np_idea_custom") {
    await ctx.answerCallbackQuery();
    s.step = "newpost_wait_prompt";
    return ctx.reply("О чём пост? Напиши тезисы или тему.", {
      reply_markup: new InlineKeyboard().text("🔙 Отмена", "flow:cancel"),
    });
  }

  // выбор тона → генерация
  if (s.step === "newpost_wait_tone" && d.startsWith("tone_")) {
    const tone = d.replace("tone_", "");
    await ctx.answerCallbackQuery();
    try {
      const { text, image_url } = await generatePostViaN8N({
        projectName: s.np_projectName!,
        theme: s.np_projectTheme || "common",
        tone,
        prompt: s.np_prompt || "",
      });

      const postId = await insertPost(s.np_projectId!, text, image_url ?? null);

      const kb = new InlineKeyboard()
        .text("✅ Опубликовать", `pub_${postId}`)
        .row()
        .text("🗑 Удалить", `delpost_${postId}`);

      const preview =
        `📝 <b>Черновик поста</b>\n` +
        `Проект: <b>${escapeHtml(s.np_projectName || "")}</b>\n\n` +
        `${escapeHtml(text)}\n\n` +
        `${image_url ? `(картинка: ${escapeHtml(image_url)})` : ""}`;

      await ctx.reply(preview, { parse_mode: "HTML", reply_markup: kb });
    } catch (e: any) {
      await ctx.reply("Ошибка генерации. Попробуй ещё раз.");
    } finally {
      delete s.step; delete s.np_projectId; delete s.np_projectName; delete s.np_projectTheme; delete s.np_prompt; delete s.np_ideas;
    }
    return;
  }

  return next();
});

// список постов
bot.callbackQuery("btn_myposts", async (ctx) => {
  await ctx.answerCallbackQuery();
  const me = ctx.state.me!;
  const projects = await listUserProjects(me.id);
  if (projects.length === 0) return ctx.reply("Нет проектов, начни с создания.", { reply_markup: MAIN_MENU });

  const kb = new InlineKeyboard();
  for (const p of projects) kb.text(p.name, `lp_proj_${p.id}`).row();
  kb.text("🔙 Отмена", "flow:cancel");
  await ctx.reply("Выбери проект:", { reply_markup: kb });
});

bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("lp_proj_")) return next();
  await ctx.answerCallbackQuery();

  const projectId = d.replace("lp_proj_", "");
  const posts = await listPosts(projectId, 5);
  if (posts.length === 0) return ctx.reply("В этом проекте пока нет постов.");

  for (const post of posts) {
    const kb = new InlineKeyboard();
    if (post.status !== "published") kb.text("✅ Опубликовать", `pub_${post.id}`).row();
    kb.text("🗑 Удалить", `delpost_${post.id}`);

    const text = post.text ?? "";
    await ctx.reply(
      `🗂 <b>Пост</b> [${post.status}] от ${new Date(post.created_at).toLocaleString()}\n\n${escapeHtml(text.slice(0, 500))}${text.length > 500 ? "..." : ""}`,
      { parse_mode: "HTML", reply_markup: kb }
    );
  }
});

// публикация поста
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("pub_")) return next();
  const postId = d.replace("pub_", "");
  await ctx.answerCallbackQuery();

  const { data: post, error } = await db
    .from("tg_posts")
    .select("id, project_id, text, image_url, status")
    .eq("id", postId)
    .single();

  if (error || !post) return ctx.reply("Пост не найден.");
  const ch = await getDefaultChannel(post.project_id);
  if (!ch) return ctx.reply("К проекту не привязан канал.");

  try {
    await sendPostToChannel(ch.tg_chat_id as unknown as number, post.text || "", post.image_url || null);
    await db.from("tg_posts").update({ status: "published" }).eq("id", post.id);
    await ctx.reply("✅ Опубликовано");
  } catch {
    await ctx.reply("Ошибка публикации.");
  }
});

// удаление поста
bot.on("callback_query:data", async (ctx, next) => {
  const d = ctx.callbackQuery.data;
  if (!d.startsWith("delpost_")) return next();
  const postId = d.replace("delpost_", "");
  await ctx.answerCallbackQuery();
  try {
    await deletePost(postId);
    await ctx.reply("🗑 Пост удалён");
  } catch {
    await ctx.reply("Не удалось удалить пост");
  }
});

// ====== тарифы (заглушка) ======
bot.callbackQuery("btn_tariffs", async (ctx) => {
  const { data: user } = await db.from("tg_users").select("*").eq("tg_user_id", ctx.from!.id).single();
  await ctx.answerCallbackQuery();
  if (!user) return ctx.reply("Профиль не найден. Нажми /start");

  const leftPosts = (user.quota_posts_month ?? 30) - (user.used_posts_month ?? 0);
  const tariff = user.tier === "pro" ? "PRO ✅" : "Бесплатный";

  return ctx.reply(
    `💳 <b>Ваш тариф:</b> ${escapeHtml(tariff)}\n` +
      `✍️ Осталось постов: ${leftPosts} из ${user.quota_posts_month ?? 30}\n\n` +
      `PRO и оплату прикрутим позже`,
    { parse_mode: "HTML" }
  );
});

// кнопка Домой
bot.callbackQuery("go_home", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.reply("Главное меню:", { reply_markup: MAIN_MENU });
});

bot.start();
console.log("Bot запущен");

