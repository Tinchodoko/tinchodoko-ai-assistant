const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

export const GROQ_TEXT_MODELS = [
  { id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' },
  { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B' },
  { id: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' },
  { id: 'openai/gpt-oss-safeguard-20b', name: 'GPT OSS Safeguard 20B' },
] as const;

export const DEFAULT_GROQ_MODEL = GROQ_TEXT_MODELS[0].id;

function parseGroqError(status: number, body: string): string {
  try {
    const data = JSON.parse(body) as { error?: { message?: string } };
    if (data.error?.message) return data.error.message;
  } catch {}
  return body || `HTTP ${status}`;
}

async function groqFetch(
  url: string,
  apiKey: string,
  init: RequestInit,
): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

export async function validateGroqApiKey(apiKey: string): Promise<string[]> {
  const key = apiKey.trim();
  if (!key) throw new Error('Ingresá una API KEY de Groq.');

  const response = await groqFetch(GROQ_MODELS_URL, key, { method: 'GET' });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Groq rechazó la conexión: ${parseGroqError(response.status, body)}`);
  }
  try {
    const data = JSON.parse(body) as { data?: Array<{ id?: string }> };
    return (data.data ?? []).map(item => item.id ?? '').filter(Boolean);
  } catch {
    throw new Error('Respuesta inválida de Groq al consultar los modelos.');
  }
}

export async function askGroq(
  apiKey: string,
  question: string,
  model: string = DEFAULT_GROQ_MODEL,
): Promise<string> {
  const key = apiKey.trim();
  if (!key) throw new Error('No hay una API KEY de Groq guardada.');

  const isSafeguard = model === 'openai/gpt-oss-safeguard-20b';
  const response = await groqFetch(GROQ_API_URL, key, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content: isSafeguard
            ? 'Analizá el mercado y devolvé SOLO JSON válido con signal BUY, SELL o WAIT, reason breve, entry, tp y sl. Usá los datos e indicadores entregados. No inventes datos.'
            : 'Respondé de forma breve y directa. Para operaciones matemáticas simples, devolvé el resultado y nada más.',
        },
        { role: 'user', content: question },
      ],
      temperature: 0.1,
      max_completion_tokens: isSafeguard ? 256 : 512,
      ...(isSafeguard ? { response_format: { type: 'json_object' } } : {}),
      ...(model === 'qwen/qwen3.8-27b'
        ? { reasoning_effort: 'none', include_reasoning: false }
        : model === 'openai/gpt-oss-20b' || model === 'openai/gpt-oss-120b'
          ? { reasoning_effort: 'low', include_reasoning: false }
          : { include_reasoning: false }),
    }),
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Groq rechazó la consulta: ${parseGroqError(response.status, body)}`);
  }

  try {
    const data = JSON.parse(body) as {
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const answer = data.choices?.[0]?.message?.content?.trim();
    if (!answer) {
      if (isSafeguard) {
        const retryResponse = await groqFetch(GROQ_API_URL, key, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [
              { role: 'system', content: 'Devolvé SOLO JSON válido. Elegí BUY, SELL o WAIT usando únicamente los datos entregados. Formato: {"signal":"BUY|SELL|WAIT","reason":"breve","entry":number|null,"tp":number|null,"sl":number|null}.' },
              { role: 'user', content: question },
            ],
            temperature: 0,
            max_completion_tokens: 256,
            response_format: { type: 'json_object' },
          }),
        });
        const retryBody = await retryResponse.text();
        if (!retryResponse.ok) throw new Error(`Groq rechazó el reintento: ${parseGroqError(retryResponse.status, retryBody)}`);
        const retryData = JSON.parse(retryBody) as { choices?: Array<{ message?: { content?: string | null } }> };
        const retryAnswer = retryData.choices?.[0]?.message?.content?.trim();
        if (retryAnswer) return retryAnswer;
      }
      throw new Error('Groq respondió sin contenido.');
    }
    return answer;
  } catch (error) {
    if (error instanceof Error && error.message !== 'Groq respondió sin contenido.') {
      throw new Error('Respuesta inválida de Groq.');
    }
    throw error;
  }
}
