const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';
const GROQ_SPEECH_URL = 'https://api.groq.com/openai/v1/audio/speech';
const GROQ_TRANSCRIPTION_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

export const GROQ_TEXT_MODELS = [
  { id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' },
  { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B' },
  { id: 'openai/gpt-oss-20b', name: 'GPT OSS 20B' },
  { id: 'openai/gpt-oss-safeguard-20b', name: 'GPT OSS Safeguard 20B' },
  { id: 'meta-llama/llama-prompt-guard-2-22m', name: 'Llama Prompt Guard 2 22M' },
  { id: 'meta-llama/llama-prompt-guard-2-86m', name: 'Llama Prompt Guard 2 86M' },
] as const;

export const GROQ_TTS_MODELS = [
  { id: 'canopylabs/orpheus-v1-english', name: 'Orpheus V1 English' },
  { id: 'canopylabs/orpheus-arabic-saudi', name: 'Orpheus Arabic Saudi' },
] as const;

export const GROQ_STT_MODELS = [
  { id: 'whisper-large-v3', name: 'Whisper Large V3' },
  { id: 'whisper-large-v3-turbo', name: 'Whisper Large V3 Turbo' },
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

  const response = await groqFetch(GROQ_API_URL, key, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content: 'Respondé de forma breve y directa. Para operaciones matemáticas simples, devolvé el resultado y nada más.',
        },
        { role: 'user', content: question },
      ],
      temperature: 0.1,
      max_completion_tokens: 512,
      ...(model === 'qwen/qwen3.8-27b'
        ? { reasoning_effort: 'none', include_reasoning: false }
        : { reasoning_effort: 'low', include_reasoning: false }),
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
    if (!answer) throw new Error('Groq respondió sin contenido.');
    return answer;
  } catch (error) {
    if (error instanceof Error && error.message !== 'Groq respondió sin contenido.') {
      throw new Error('Respuesta inválida de Groq.');
    }
    throw error;
  }
}

export async function synthesizeGroqSpeech(
  apiKey: string,
  input: string,
  model: string = GROQ_TTS_MODELS[0].id,
  voice: string = 'autumn',
): Promise<ArrayBuffer> {
  const key = apiKey.trim();
  if (!key) throw new Error('No hay una API KEY de Groq guardada.');

  const response = await groqFetch(GROQ_SPEECH_URL, key, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: input.slice(0, 200),
      voice,
      response_format: 'wav',
    }),
  });

  if (!response.ok) {
    throw new Error(`Groq rechazó la síntesis de voz: ${parseGroqError(response.status, await response.text())}`);
  }
  return response.arrayBuffer();
}

export async function transcribeGroqAudio(
  apiKey: string,
  audio: Blob,
  model: string = GROQ_STT_MODELS[1].id,
  filename: string = 'audio.wav',
): Promise<string> {
  const key = apiKey.trim();
  if (!key) throw new Error('No hay una API KEY de Groq guardada.');

  const form = new FormData();
  form.append('file', audio, filename);
  form.append('model', model);

  const response = await groqFetch(GROQ_TRANSCRIPTION_URL, key, {
    method: 'POST',
    body: form,
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Groq rechazó la transcripción: ${parseGroqError(response.status, body)}`);
  }

  try {
    const data = JSON.parse(body) as { text?: string };
    const text = data.text?.trim();
    if (!text) throw new Error('Groq respondió sin transcripción.');
    return text;
  } catch (error) {
    if (error instanceof Error && error.message !== 'Groq respondió sin transcripción.') {
      throw new Error('Respuesta inválida de Groq en la transcripción.');
    }
    throw error;
  }
}
