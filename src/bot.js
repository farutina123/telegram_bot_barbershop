import 'dotenv/config';
import { Telegraf, Markup } from 'telegraf';

import {
  activeBookingsForUser,
  buildAiContextBlock,
  cancelBooking,
  createBooking,
  generateSlotTemplates,
  getBooking,
  initDatabase,
  listServices,
  masterById,
  mastersForService,
  rescheduleBooking,
  serviceById,
  slotOccupied,
} from './database.js';
import { answerUserQuestion, isAiEnabled } from './ai.js';
import { getSession, patchDraft, resetToMenu, setState } from './session.js';

initDatabase();

const BOT_TOKEN = process.env.BOT_TOKEN;
const MANAGER_CHAT_ID = process.env.MANAGER_CHAT_ID
  ? Number(process.env.MANAGER_CHAT_ID)
  : null;

if (!BOT_TOKEN) {
  console.error('Укажите BOT_TOKEN в файле .env');
  process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);

function mainMenuKb() {
  return Markup.keyboard([
    ['📅 Запись', '❌ Отмена записи'],
    ['🔄 Перенос', '❓ Задать вопрос'],
    ['🏠 Главное меню'],
  ]).resize();
}

/** Вне главного меню — только возврат (остальные кнопки скрыты). */
function onlyMainMenuKb() {
  return Markup.keyboard([['🏠 Главное меню']]).resize();
}

async function notifyManager(ctx, text) {
  if (MANAGER_CHAT_ID == null || Number.isNaN(MANAGER_CHAT_ID)) return;
  try {
    await ctx.telegram.sendMessage(MANAGER_CHAT_ID, text);
  } catch (e) {
    console.error('Не удалось отправить уведомление менеджеру:', e.message);
  }
}

function formatBookingLine(b) {
  const svc = serviceById(b.serviceId);
  const m = masterById(b.masterId);
  const svcName = svc?.name ?? b.serviceId;
  const masterName = m?.name ?? b.masterId;
  const when = new Date(b.startIso).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
  return `#${b.id} · ${svcName} · ${masterName} · ${when}`;
}

function buildConfirmSummary(draft) {
  const svc = serviceById(draft.serviceId);
  const m = masterById(draft.masterId);
  return [
    `Услуга: ${svc?.name}`,
    `Мастер: ${m?.name}`,
    `Время: ${draft.slotLabel}`,
    `Имя: ${draft.clientName}`,
    svc?.priceRub ? `Ориентировочно: ${svc.priceRub} ₽` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

function messageLooksCyrillic(text) {
  return /[\u0400-\u04FF]/.test(text);
}

/** FAQ без сети (язык ответа совпадает с языком запроса — эвристика по кириллице). */
function keywordFaqReply(text) {
  const lower = text.toLowerCase();
  const ru = messageLooksCyrillic(text);

  if (ru) {
    if (/адрес|где вы|локац/.test(lower)) {
      return 'Мы находимся по адресу: ул. Примерная, 1 (данные для демо).';
    }
    if (/режим|час|работаете|открыт/.test(lower)) {
      return 'Работаем ежедневно кроме воскресенья, с 10:00 до 18:00.';
    }
    if (/цен|стоим|сколько/.test(lower)) {
      return listServices()
        .map((s) => `• ${s.name}: от ${s.priceRub} ₽`)
        .join('\n');
    }
    return 'Спасибо за сообщение. Если нужна запись — воспользуйтесь кнопкой «📅 Запись».';
  }

  if (/\b(where|address|location)\b/.test(lower)) {
    return 'We are at: Example St. 1 (demo data).';
  }
  if (/\b(hours|open|opening|schedule|when do you)\b/.test(lower)) {
    return 'We are open every day except Sunday, 10:00–18:00.';
  }
  if (/\b(price|cost|how much)\b/.test(lower)) {
    return listServices()
      .map((s) => `• ${s.name}: from ${s.priceRub} ₽`)
      .join('\n');
  }
  return 'Thanks for your message. To book, use the «📅 Запись» button below.';
}

function fallbackUnknownReply(text) {
  return messageLooksCyrillic(text)
    ? 'Не понял сообщение. Выберите действие кнопкой ниже или нажмите «❓ Задать вопрос».'
    : "I didn't quite get that. Use the buttons below or tap «❓ Задать вопрос» to ask.";
}

/** LLM по свободному тексту; без ключа — null. Перед запросом — индикатор набора. */
async function freeTextViaLlmOrNull(ctx, text) {
  if (!isAiEnabled()) return null;
  try {
    await ctx.sendChatAction('typing');
    return await answerUserQuestion(text, buildAiContextBlock());
  } catch (e) {
    console.warn('LLM:', e.message);
    return null;
  }
}

/** Свободные слоты под услугу и выбранного мастера (или все подходящие мастера). */
function computeSlotOptions(serviceId, masterChoice, excludeBookingId) {
  const svc = serviceById(serviceId);
  if (!svc) return [];

  const allowedMasters =
    masterChoice === '_any'
      ? mastersForService(serviceId).map((x) => x.id)
      : [masterChoice];

  const now = Date.now();
  const templates = generateSlotTemplates();

  const options = [];
  for (const t of templates) {
    if (!allowedMasters.includes(t.masterId)) continue;
    if (new Date(t.startIso).getTime() <= now) continue;
    if (
      slotOccupied(t.masterId, t.startIso, svc.durationMin, excludeBookingId)
    ) {
      continue;
    }
    options.push({
      masterId: t.masterId,
      startIso: t.startIso,
      label: t.label,
    });
  }

  options.sort(
    (a, b) => new Date(a.startIso).getTime() - new Date(b.startIso).getTime(),
  );

  return options.slice(0, 24);
}

bot.command('start', async (ctx) => {
  resetToMenu(ctx.from.id);
  await ctx.reply(
    'Добро пожаловать в барбершоп. Выберите действие:',
    mainMenuKb(),
  );
});

bot.hears('🏠 Главное меню', async (ctx) => {
  resetToMenu(ctx.from.id);
  await ctx.reply('Главное меню.', mainMenuKb());
});

bot.hears('📅 Запись', async (ctx) => {
  const uid = ctx.from.id;
  setState(uid, 'BOOK_SERVICE', {});
  const rows = listServices().map((s) =>
    Markup.button.callback(`${s.name} (${s.durationMin} мин)`, `s:${s.id}`),
  );
  const chunked = [];
  for (let i = 0; i < rows.length; i += 2) {
    chunked.push(rows.slice(i, i + 2));
  }
  await ctx.reply('Выберите услугу:', onlyMainMenuKb());
  await ctx.reply('Варианты:', Markup.inlineKeyboard(chunked));
});

bot.hears('❌ Отмена записи', async (ctx) => {
  const uid = ctx.from.id;
  const list = activeBookingsForUser(uid);
  if (!list.length) {
    await ctx.reply('У вас нет активных записей.', mainMenuKb());
    return;
  }
  setState(uid, 'CANCEL_PICK', {});
  const buttons = list.map((b) => [
    Markup.button.callback(formatBookingLine(b), `c:${b.id}`),
  ]);
  await ctx.reply('Выберите запись для отмены:', onlyMainMenuKb());
  await ctx.reply('Записи:', Markup.inlineKeyboard(buttons));
});

bot.hears('🔄 Перенос', async (ctx) => {
  const uid = ctx.from.id;
  const list = activeBookingsForUser(uid);
  if (!list.length) {
    await ctx.reply('У вас нет активных записей.', mainMenuKb());
    return;
  }
  setState(uid, 'RESCHEDULE_PICK', {});
  const buttons = list.map((b) => [
    Markup.button.callback(formatBookingLine(b), `r:${b.id}`),
  ]);
  await ctx.reply('Выберите запись для переноса:', onlyMainMenuKb());
  await ctx.reply('Записи:', Markup.inlineKeyboard(buttons));
});

bot.hears('❓ Задать вопрос', async (ctx) => {
  setState(ctx.from.id, 'QUESTION', {});
  await ctx.reply(
    'Напишите вопрос одним сообщением. Для возврата нажмите «Главное меню».',
    onlyMainMenuKb(),
  );
});

bot.on('callback_query', async (ctx) => {
  const uid = ctx.from.id;
  const data = ctx.callbackQuery.data;
  const session = getSession(uid);

  try {
    if (data.startsWith('s:')) {
      const serviceId = data.slice(2);
      if (!serviceById(serviceId)) return ctx.answerCbQuery('Неизвестная услуга');
      const masters = mastersForService(serviceId);
      setState(uid, 'BOOK_MASTER', { serviceId });

      if (masters.length === 1) {
        const only = masters[0].id;
        const options = computeSlotOptions(serviceId, only);
        patchDraft(uid, {
          masterId: only,
          slotOptions: options,
        });
        setState(uid, 'BOOK_SLOT');
        if (!options.length) {
          await ctx.editMessageText(
            'К сожалению, свободных слотов нет. Попробуйте позже или другую услугу.',
          );
          await ctx.answerCbQuery();
          return;
        }
        const slotRows = options.map((opt, idx) => [
          Markup.button.callback(opt.label, `t:${idx}`),
        ]);
        await ctx.editMessageText('Выберите время:', Markup.inlineKeyboard(slotRows));
        await ctx.answerCbQuery();
        return;
      }

      const masterButtons = masters.map((m) => [
        Markup.button.callback(m.name, `m:${m.id}`),
      ]);
      masterButtons.push([
        Markup.button.callback('Не важно (любой мастер)', 'm:*'),
      ]);

      await ctx.editMessageText(
        'Выберите мастера:',
        Markup.inlineKeyboard(masterButtons),
      );
      await ctx.answerCbQuery();
      return;
    }

    if (data.startsWith('m:')) {
      if (session.state !== 'BOOK_MASTER') {
        await ctx.answerCbQuery('Устаревшее действие');
        return;
      }
      const raw = data.slice(2);
      const serviceId = session.draft.serviceId;
      const masterChoice = raw === '*' ? '_any' : raw;
      if (masterChoice !== '_any' && !masterById(masterChoice)) {
        await ctx.answerCbQuery('Неизвестный мастер');
        return;
      }

      const options = computeSlotOptions(serviceId, masterChoice);
      patchDraft(uid, { masterId: masterChoice, slotOptions: options });
      setState(uid, 'BOOK_SLOT');

      if (!options.length) {
        await ctx.editMessageText(
          'Нет свободных слотов. Выберите другую услугу или попробуйте позже.',
        );
        await ctx.answerCbQuery();
        return;
      }

      const slotRows = options.map((opt, idx) => [
        Markup.button.callback(opt.label, `t:${idx}`),
      ]);
      await ctx.editMessageText('Выберите время:', Markup.inlineKeyboard(slotRows));
      await ctx.answerCbQuery();
      return;
    }

    if (data.startsWith('t:')) {
      const idx = Number(data.slice(2));
      const draft = getSession(uid).draft;
      const opts = draft.slotOptions;
      if (!Array.isArray(opts) || !opts[idx]) {
        await ctx.answerCbQuery('Слот недоступен');
        return;
      }
      const picked = opts[idx];
      patchDraft(uid, {
        slotIndex: idx,
        masterId: picked.masterId,
        startIso: picked.startIso,
        slotLabel: picked.label,
      });
      setState(uid, 'BOOK_NAME');
      await ctx.editMessageText('Время выбрано.');
      await ctx.answerCbQuery();
      await ctx.reply(
        'Напишите, как к вам обращаться (имя для записи).',
        onlyMainMenuKb(),
      );
      return;
    }

    if (data === 'bc:t') {
      const { serviceId, masterId } = getSession(uid).draft;
      if (!serviceId) {
        await ctx.answerCbQuery();
        return;
      }
      const resolvedMaster =
        masterId === '_any' ? '_any' : masterId || mastersForService(serviceId)[0]?.id;
      const options = computeSlotOptions(serviceId, resolvedMaster || '_any');
      patchDraft(uid, { slotOptions: options });
      setState(uid, 'BOOK_SLOT');
      if (!options.length) {
        await ctx.editMessageText('Нет свободных слотов для переноса внутри потока.');
        await ctx.answerCbQuery();
        return;
      }
      const slotRows = options.map((opt, idx) => [
        Markup.button.callback(opt.label, `t:${idx}`),
      ]);
      await ctx.editMessageText('Выберите новое время:', Markup.inlineKeyboard(slotRows));
      await ctx.answerCbQuery();
      return;
    }

    if (data === 'bc:s') {
      setState(uid, 'BOOK_SERVICE', {});
      const rows = listServices().map((s) =>
        Markup.button.callback(`${s.name} (${s.durationMin} мин)`, `s:${s.id}`),
      );
      const chunked = [];
      for (let i = 0; i < rows.length; i += 2) {
        chunked.push(rows.slice(i, i + 2));
      }
      await ctx.editMessageText('Выберите услугу:', Markup.inlineKeyboard(chunked));
      await ctx.answerCbQuery();
      return;
    }

    if (data === 'by') {
      const draft = getSession(uid).draft;
      const svc = serviceById(draft.serviceId);
      if (!svc || !draft.masterId || !draft.startIso || !draft.clientName) {
        await ctx.answerCbQuery('Данные записи неполные');
        return;
      }

      const booking = createBooking({
        userId: uid,
        username: ctx.from.username,
        clientName: draft.clientName,
        serviceId: draft.serviceId,
        masterId: draft.masterId,
        startIso: draft.startIso,
        durationMin: svc.durationMin,
      });

      resetToMenu(uid);
      await ctx.editMessageText(
        `Запись подтверждена.\n${formatBookingLine({ ...booking, serviceId: booking.serviceId })}`,
      );
      await ctx.answerCbQuery();

      const mgrText = [
        '📌 Новая запись',
        `ID: ${booking.id}`,
        `Клиент: ${draft.clientName} (@${ctx.from.username ?? '—'}, id ${uid})`,
        buildConfirmSummary({ ...draft, clientName: draft.clientName }),
      ].join('\n');
      await notifyManager(ctx, mgrText);
      await ctx.reply('Можно выбрать следующее действие:', mainMenuKb());
      return;
    }

    if (data === 'bn') {
      resetToMenu(uid);
      await ctx.editMessageText('Запись не сохранена.');
      await ctx.answerCbQuery();
      await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
      return;
    }

    if (data.startsWith('c:')) {
      const bookingId = data.slice(2);
      const b = getBooking(bookingId);
      if (!b || b.userId !== uid || b.status !== 'active') {
        await ctx.answerCbQuery('Запись не найдена');
        return;
      }
      patchDraft(uid, { pendingBookingId: bookingId });
      setState(uid, 'CANCEL_CONFIRM');
      await ctx.editMessageText(
        `Отменить эту запись?\n${formatBookingLine(b)}`,
        Markup.inlineKeyboard([
          [Markup.button.callback('Да, отменить', 'cf:y')],
          [Markup.button.callback('Нет', 'cf:n')],
        ]),
      );
      await ctx.answerCbQuery();
      return;
    }

    if (data === 'cf:y') {
      const bid = session.draft.pendingBookingId;
      const b = bid ? cancelBooking(bid) : null;
      resetToMenu(uid);
      if (!b) {
        await ctx.editMessageText('Не удалось отменить запись.');
      } else {
        await ctx.editMessageText(`Запись #${b.id} отменена.`);
        await notifyManager(
          ctx,
          `❌ Отмена записи #${b.id}\n${formatBookingLine({ ...b, status: 'active' })}\nКлиент: ${b.clientName} (id ${uid})`,
        );
      }
      await ctx.answerCbQuery();
      await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
      return;
    }

    if (data === 'cf:n') {
      resetToMenu(uid);
      await ctx.editMessageText('Отмена отменена 🙂');
      await ctx.answerCbQuery();
      await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
      return;
    }

    if (data.startsWith('r:')) {
      const bookingId = data.slice(2);
      const b = getBooking(bookingId);
      if (!b || b.userId !== uid || b.status !== 'active') {
        await ctx.answerCbQuery('Запись не найдена');
        return;
      }
      const options = computeSlotOptions(b.serviceId, b.masterId, b.id);
      patchDraft(uid, {
        pendingBookingId: bookingId,
        rescheduleSlotOptions: options,
      });
      setState(uid, 'RESCHEDULE_SLOT');
      if (!options.length) {
        await ctx.editMessageText(
          'Нет свободных слотов для переноса. Попробуйте позже.',
        );
        await ctx.answerCbQuery();
        resetToMenu(uid);
        await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
        return;
      }
      const slotRows = options.map((opt, idx) => [
        Markup.button.callback(opt.label, `rz:${idx}`),
      ]);
      await ctx.editMessageText(
        'Выберите новое время:',
        Markup.inlineKeyboard(slotRows),
      );
      await ctx.answerCbQuery();
      return;
    }

    if (data.startsWith('rz:')) {
      const idx = Number(data.slice(3));
      const opts = session.draft.rescheduleSlotOptions;
      if (!Array.isArray(opts) || !opts[idx]) {
        await ctx.answerCbQuery('Слот недоступен');
        return;
      }
      const picked = opts[idx];
      patchDraft(uid, {
        reschedulePick: picked,
      });
      setState(uid, 'RESCHEDULE_CONFIRM');
      const bid = session.draft.pendingBookingId;
      const b = bid ? getBooking(bid) : null;
      await ctx.editMessageText(
        [
          'Подтвердите перенос:',
          b ? formatBookingLine(b) : '',
          `Новое время: ${picked.label}`,
        ]
          .filter(Boolean)
          .join('\n'),
        Markup.inlineKeyboard([
          [Markup.button.callback('Подтвердить', 'rf:y')],
          [Markup.button.callback('Отмена', 'rf:n')],
        ]),
      );
      await ctx.answerCbQuery();
      return;
    }

    if (data === 'rf:y') {
      const bid = session.draft.pendingBookingId;
      const pick = session.draft.reschedulePick;
      const old = bid ? getBooking(bid) : null;
      const svc = old ? serviceById(old.serviceId) : null;
      if (
        !old ||
        !pick ||
        !svc ||
        slotOccupied(pick.masterId, pick.startIso, svc.durationMin, old.id)
      ) {
        resetToMenu(uid);
        await ctx.editMessageText('Перенос невозможен (слот занят).');
        await ctx.answerCbQuery();
        await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
        return;
      }

      rescheduleBooking(old.id, pick.startIso, pick.masterId, svc.durationMin);
      resetToMenu(uid);
      await ctx.editMessageText(`Запись #${old.id} перенесена на ${pick.label}.`);
      await ctx.answerCbQuery();
      await notifyManager(
        ctx,
        `🔄 Перенос записи #${old.id}\n${formatBookingLine(getBooking(old.id))}\nКлиент: ${old.clientName} (id ${uid})`,
      );
      await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
      return;
    }

    if (data === 'rf:n') {
      resetToMenu(uid);
      await ctx.editMessageText('Перенос отменён.');
      await ctx.answerCbQuery();
      await ctx.telegram.sendMessage(uid, 'Главное меню.', mainMenuKb());
      return;
    }

    await ctx.answerCbQuery();
  } catch (e) {
    console.error(e);
    await ctx.answerCbQuery('Ошибка');
  }
});

bot.on('text', async (ctx, next) => {
  const uid = ctx.from.id;
  const session = getSession(uid);
  const text = ctx.message.text.trim();

  if (text.startsWith('/')) return next();

  const menuButtons = [
    '📅 Запись',
    '❌ Отмена записи',
    '🔄 Перенос',
    '❓ Задать вопрос',
    '🏠 Главное меню',
  ];
  if (menuButtons.includes(text)) return next();

  if (session.state === 'BOOK_NAME') {
    if (text.length < 2 || text.length > 80) {
      await ctx.reply('Введите имя от 2 до 80 символов.');
      return;
    }
    patchDraft(uid, { clientName: text });
    setState(uid, 'BOOK_CONFIRM');
    const summary = buildConfirmSummary({
      ...session.draft,
      clientName: text,
    });
    await ctx.reply('Проверьте запись:', onlyMainMenuKb());
    await ctx.reply(
      `${summary}\n\nПодтверждаете запись?`,
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ Да', 'by')],
        [Markup.button.callback('❌ Нет', 'bn')],
        [
          Markup.button.callback('Изменить время', 'bc:t'),
          Markup.button.callback('Изменить услугу', 'bc:s'),
        ],
      ]),
    );
    return;
  }

  if (session.state === 'QUESTION') {
    let answer = await freeTextViaLlmOrNull(ctx, text);
    if (!answer) answer = keywordFaqReply(text);
    await ctx.reply(answer, mainMenuKb());
    resetToMenu(uid);
    return;
  }

  let fallbackUnknown = fallbackUnknownReply(text);
  const aiUnknown = await freeTextViaLlmOrNull(ctx, text);
  if (aiUnknown) fallbackUnknown = aiUnknown;

  await ctx.reply(fallbackUnknown, mainMenuKb());
});

bot.catch((err, ctx) => {
  console.error('Ошибка:', err);
  if (ctx?.reply) ctx.reply('Произошла ошибка. Попробуйте /start.');
});

async function launchBot() {
  try {
    await bot.telegram.deleteWebhook({ drop_pending_updates: true });
  } catch (e) {
    console.warn('deleteWebhook:', e.message);
  }

  const attempts = 6;
  for (let i = 0; i < attempts; i++) {
    try {
      await bot.launch({ dropPendingUpdates: true });
      console.log('Бот запущен');
      return;
    } catch (err) {
      const code = err?.response?.error_code;
      if (code === 409 && i < attempts - 1) {
        const waitMs = 3000 + i * 2000;
        console.warn(
          `Telegram 409 (параллельный getUpdates). Пауза ${waitMs / 1000} с, попытка ${i + 2}/${attempts}…`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      console.error('Не удалось запустить бота:', err);
      process.exit(1);
    }
  }
}

launchBot();

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
