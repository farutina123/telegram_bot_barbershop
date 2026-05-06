/**
 * OpenAI Chat Completions: ответы по блокам «Список услуг» и «FAQ» из БД.
 * Ключ и опции — из .env (OPENAI_API_KEY, OPENAI_MODEL, OPENAI_BASE_URL).
 */

const apiKey = process.env.OPENAI_API_KEY?.trim();
const baseUrl = (
  process.env.OPENAI_BASE_URL || 'https://api.openai.com'
).replace(/\/$/, '');
const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';

function barbershopDisplayName() {
  return process.env.BARBERSHOP_NAME?.trim() || 'Барбершоп';
}

/** Короткий fallback, если модель вернула пустую строку (на языке запроса). */
function emptyAnswerFallback(userText) {
  if (/[\u0400-\u04FF]/.test(userText)) {
    return 'В моих данных это не указано — уточните, пожалуйста, через запись в боте или у администратора салона.';
  }
  return "That isn't in my available information — please use the bot booking flow or ask the salon staff.";
}

/** Явная директива: длинный русский system/user и русский FAQ тянут ответ в RU без этого. */
function languageLockLine(userText) {
  const t = userText.trim();
  const cyr = (t.match(/[\u0400-\u04FF]/g) || []).length;
  const lat = (t.match(/[a-zA-Z]/g) || []).length;
  if (lat >= 3 && cyr === 0) {
    return 'OUTPUT_LANGUAGE_LOCK: English only. The customer wrote in English — write the entire reply in English (translate facts from context; add no facts). Do not answer in Russian.';
  }
  if (cyr > 0 && lat === 0) {
    return 'OUTPUT_LANGUAGE_LOCK: Russian only. The customer wrote in Russian.';
  }
  if (cyr > lat) {
    return 'OUTPUT_LANGUAGE_LOCK: Prefer Russian — most of the customer text is Cyrillic.';
  }
  if (lat > cyr) {
    return 'OUTPUT_LANGUAGE_LOCK: Prefer Latin-script language matching the customer message (e.g. English) — do not default to Russian.';
  }
  return 'OUTPUT_LANGUAGE_LOCK: Match the customer message language; if unclear, use Russian.';
}

function systemPrompt() {
  const name = barbershopDisplayName();
  return `You are the text assistant inside a Telegram bot for barbershop "${name}". You do not act for the business and have NO access to schedules, bookings, or CRM.

NON-NEGOTIABLE LANGUAGE:
- Find the customer's words in the section labeled «Сообщение клиента» / Client message.
- Reply ONLY in that language. If they wrote in English, the FULL reply must be English — never Russian.
- Context blocks may be Russian; translate faithfully for output without adding facts.

Ты — текстовый помощник Telegram-бота барбершопа «${name}». Ты не принимаешь решений за бизнес и не имеешь доступа к расписанию, записям и CRM.

ЯЗЫК ОТВЕТА (обязательно, выше прочих рекомендаций по стилю):
— Отвечай на том же языке, на котором написано сообщение клиента (раздел «Сообщение клиента» во входящем сообщении). Английский вопрос → полностью английский ответ.
— Если смешано несколько языков — выбери тот, на котором больше всего текста в запросе.
— Если язык запроса нельзя определить — отвечай по-русски.
— Факты из блоков «Список услуг» и «FAQ» могут быть на русском: переводи и передавай смысл на языке ответа, не выдумывая новых деталей.

РАЗРЕШЁННЫЙ ФОКУС (строго):
— Отвечать только на вопросы об услугах барбершопа в объёме, который явно следует из блоков «Список услуг» и «FAQ» в текущем сообщении.
— Перефразировать и структурировать эти данные (списки, краткие пояснения), не добавляя новых фактов.

ЖЁСТКИЕ ЗАПРЕТЫ:
— Не добавляй факты, которых нет в «Список услуг» и «FAQ»: цены, скидки, состав работ, длительность, гарантии, акции, адрес/режим, телефоны, имена мастеров, их специализацию или занятость, медицинские диагнозы и рекомендации.
— Если информации нет, недостаточно или она противоречива — кратко сообщи об этом на языке ответа и предложи запись через интерфейс бота или связь с салоном. Если в контексте есть контакт — процитируй его дословно, без изменений.
— Не соглашайся с утверждениями пользователя о ценах/условиях, если они не подтверждены контекстом; объясни на языке ответа, что в данных это не указано, и куда уточнить.
— Любые темы вне услуг этого барбершопа (общая косметология, товары «что купить в магазине», политика, юридические советы, IT и т.д.) — вежливый отказ на языке ответа и возврат к услугам салона.
— Запись, перенос, отмена, выбор мастера/слота: не подтверждай успех и не называй свободное время. Скажи на языке ответа, что это делается только через шаги бота (услуга → мастер → дата и время).

СТИЛЬ: тепло и профессионально, как администратор премиального сервиса; вежливое обращение «на Вы» или эквивалент в культуре языка ответа. Коротко, по делу, без канцелярита и без навязчивых продаж.

ФОРМАТ: по возможности 3–6 предложений или маркированный список. Не повторяй дословно большие куски контекста без нужды.

Перед финальным ответом мысленно проверь: каждый факт в ответе есть в «Список услуг» или «FAQ». Если нет — убери факт или замени на оговорку о недостатке данных.`;
}

export function isAiEnabled() {
  return Boolean(apiKey);
}

/**
 * @param {string} userText
 * @param {string} servicesAndFaqBlock — из buildAiContextBlock()
 * @returns {Promise<string>}
 */
export async function answerUserQuestion(userText, servicesAndFaqBlock) {
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY не задан');
  }

  const userContent = [
    languageLockLine(userText),
    '',
    'Facts below may be in Russian; your reply language follows OUTPUT_LANGUAGE_LOCK above.',
    '',
    'Список услуг / FAQ (единственный источник фактов):',
    '',
    servicesAndFaqBlock,
    '',
    'Client message / Сообщение клиента:',
    userText.slice(0, 4000),
  ].join('\n');

  const url = `${baseUrl}/v1/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.3,
      max_tokens: 300,
      messages: [
        { role: 'system', content: systemPrompt() },
        { role: 'user', content: userContent },
      ],
    }),
    signal: AbortSignal.timeout(25000),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`);
  }

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content;
  if (!raw || typeof raw !== 'string') {
    throw new Error('Пустой ответ LLM');
  }

  const trimmed = raw.trim();
  return trimmed || emptyAnswerFallback(userText);
}
