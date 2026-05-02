/**
 * LLM: свободный текст — намерение, FAQ, извлечение подсказок по услуге/времени.
 * Совместимо с OpenAI API и провайдерами с тем же Chat Completions (BASE_URL).
 */

const apiKey = process.env.OPENAI_API_KEY?.trim();
const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com').replace(
  /\/$/,
  '',
);
const model = process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';

export function isAiEnabled() {
  return Boolean(apiKey);
}

/**
 * @param {string} userText
 * @param {string} businessContextBlock — из buildAiContextBlock()
 * @returns {Promise<{ intent: string, reply_ru: string, extracted: { service_id?: string|null, datetime_hint_ru?: string|null } }>}
 */
export async function interpretFreeText(userText, businessContextBlock) {
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY не задан');
  }

  const system = [
    'Ты помощник барбершопа в Telegram. Отвечай кратко по-русски.',
    'Верни ТОЛЬКО один JSON-объект без markdown, формат:',
    '{"intent":"faq"|"booking"|"cancel"|"reschedule"|"other","reply_ru":"текст пользователю","extracted":{"service_id":null или id услуги из контекста,"datetime_hint_ru":null или краткая формулировка желаемого времени/даты}}',
    'intent: faq — вопрос о ценах/адресе/режиме; booking — хочет записаться; cancel — отменить; reschedule — перенести; other — прочее.',
    'В reply_ru не выдумывай цены и услуги вне контекста. Если нужна запись/отмена/перенос — мягко скажи использовать кнопки меню.',
    '',
    businessContextBlock,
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
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userText.slice(0, 2000) },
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

  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new Error('LLM вернула не JSON');
  }

  const intent = typeof parsed.intent === 'string' ? parsed.intent : 'other';
  const reply_ru =
    typeof parsed.reply_ru === 'string' && parsed.reply_ru.trim()
      ? parsed.reply_ru.trim()
      : 'Напишите, пожалуйста, точнее — или воспользуйтесь кнопками меню.';
  const extracted = parsed.extracted && typeof parsed.extracted === 'object'
    ? parsed.extracted
    : {};

  return {
    intent,
    reply_ru,
    extracted: {
      service_id:
        extracted.service_id === null || extracted.service_id === undefined
          ? null
          : String(extracted.service_id).trim() || null,
      datetime_hint_ru:
        extracted.datetime_hint_ru === null ||
        extracted.datetime_hint_ru === undefined
          ? null
          : String(extracted.datetime_hint_ru).trim() || null,
    },
  };
}

/** Дополняет ответ подсказками по извлечённым данным и намерению. */
export function enrichReplyForTelegram(aiResult, validServiceIds) {
  const ids = new Set(validServiceIds);
  let text = aiResult.reply_ru;

  const sid = aiResult.extracted?.service_id;
  if (sid && ids.has(sid)) {
    text += `\n\n💡 Упомянута услуга из списка (id «${sid}») — в меню нажмите «📅 Запись» и выберите её.`;
  }

  const hint = aiResult.extracted?.datetime_hint_ru;
  if (
    hint &&
    (aiResult.intent === 'booking' || aiResult.intent === 'reschedule')
  ) {
    text += `\n\n🕐 Пожелание по времени: ${hint}. Точное время выберите из доступных слотов после услуги и мастера.`;
  }

  if (
    aiResult.intent === 'booking' ||
    aiResult.intent === 'cancel' ||
    aiResult.intent === 'reschedule'
  ) {
    text +=
      '\n\nДействия: 📅 Запись · ❌ Отмена записи · 🔄 Перенос — кнопки внизу.';
  }

  return text;
}
