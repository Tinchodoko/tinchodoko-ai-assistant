const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1';

let openRouterActiveRequests = 0;
let openRouterLastStartAt = 0;
const OPENROUTER_EXECUTION_SPACING_MS = 3000;
const openRouterQueue: Array<() => void> = [];
const OPENROUTER_MAX_CONCURRENCY = 2;

async function waitForOpenRouterExecutionSpacing(): Promise<void> {
  const elapsed = Date.now() - openRouterLastStartAt;
  const waitMs = Math.max(0, OPENROUTER_EXECUTION_SPACING_MS - elapsed);
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
  openRouterLastStartAt = Date.now();
}

async function withOpenRouterConcurrency<T>(task: () => Promise<T>): Promise<T> {
  if (openRouterActiveRequests >= OPENROUTER_MAX_CONCURRENCY) {
    await new Promise<void>(resolve => openRouterQueue.push(resolve));
  }
  openRouterActiveRequests += 1;
  try {
    await waitForOpenRouterExecutionSpacing();
    return await task();
  } finally {
    openRouterActiveRequests -= 1;
    openRouterQueue.shift()?.();
  }
}

function retryDelaySeconds(headers: Headers, attempt: number): number {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(1, Math.min(seconds, 30));
  }
  const reset = headers.get('x-ratelimit-reset');
  if (reset) {
    const raw = Number(reset);
    if (Number.isFinite(raw)) {
      const ms = raw > 1_000_000_000_000 ? raw - Date.now() : raw * 1000;
      if (ms > 0) return Math.min(30, ms / 1000 + 1);
    }
  }
  return Math.min(12, 1.5 * Math.pow(2, attempt));
}

export const OPENROUTER_TEXT_MODELS = [
  { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017' },
  { id: 'openai/gpt-6-luna', name: 'GPT-6 Luna' },
  { id: 'baidu/ernie-5.5-flash-preview:free', name: 'ERNIE 5.5 Flash Preview' },
  { id: 'liquid/lfm-3-1.7b:free', name: 'LFM3-1.7B' },
] as const;

export const DEFAULT_OPENROUTER_MODEL = OPENROUTER_TEXT_MODELS[0].id;

function parseOpenRouterError(status: number, body: string): string {
  try {
    const data = JSON.parse(body) as { error?: { message?: string; code?: number; metadata?: { raw?: string; provider_name?: string } } };
    const message=data.error?.message;
    const provider=data.error?.metadata?.provider_name;
    const raw=data.error?.metadata?.raw;
    if (message) return [message,provider?(`Proveedor: ${provider}`):'',raw?(`Detalle: ${raw}`):''].filter(Boolean).join(' · ');
  } catch {}
  return body || `HTTP ${status}`;
}

async function openRouterFetch(url: string, apiKey: string, init: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-Title': 'Tinchodoko AI Assistant',
      ...(init.headers ?? {}),
    },
  });
}

export async function validateOpenRouterApiKey(apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (!key) throw new Error('Ingresá una API KEY de OpenRouter.');

  const response = await openRouterFetch(`${OPENROUTER_API_URL}/key`, key, { method: 'GET' });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`OpenRouter rechazó la API KEY: ${parseOpenRouterError(response.status, body)}`);
  }

  try {
    const data = JSON.parse(body) as { data?: { label?: string; usage?: number } };
    if (!data.data) throw new Error('OpenRouter no devolvió información válida de la API KEY.');
  } catch (error) {
    if (error instanceof Error && error.message === 'OpenRouter no devolvió información válida de la API KEY.') throw error;
    throw new Error('Respuesta inválida de OpenRouter al verificar la API KEY.');
  }
}

function choiceFinishReason(body: string): string | null {
  try {
    const data = JSON.parse(body) as { choices?: Array<{ finish_reason?: string | null }> };
    return data.choices?.[0]?.finish_reason ?? null;
  } catch {
    return null;
  }
}

function extractOpenRouterAnswer(body: string): string {
  const data = JSON.parse(body) as {
    choices?: Array<{
      finish_reason?: string | null;
      message?: {
        content?: string | Array<{ type?: string; text?: string }> | null;
        reasoning?: string | null;
      };
    }>;
  };
  const choice = data.choices?.[0];
  const raw = choice?.message?.content;
  const answer = typeof raw === 'string'
    ? raw.trim()
    : Array.isArray(raw) ? raw.map(part => part.text ?? '').join('').trim() : '';
  if (answer) return answer;
  const finish = choice?.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : '';
  throw new Error(`OpenRouter devolvió una respuesta vacía${finish}.`);
}

export async function askOpenRouter(
  apiKey: string,
  question: string,
  model: string = DEFAULT_OPENROUTER_MODEL,
): Promise<string> {
  const key = apiKey.trim();
  if (!key) throw new Error('No hay una API KEY de OpenRouter guardada.');
  if (!OPENROUTER_TEXT_MODELS.some(item => item.id === model)) {
    throw new Error('El modelo seleccionado no está habilitado en esta integración.');
  }

  return withOpenRouterConcurrency(async () => {
    const modelConfig = {
      'deepseek/deepseek-v4.1-flash-1017': { maxCompletionTokens: 768, disableReasoning: false, reasoningEffort: undefined },
            'openai/gpt-6-luna': { maxCompletionTokens: 768, disableReasoning: false, reasoningEffort: undefined },
      'baidu/ernie-5.5-flash-preview:free': { maxCompletionTokens: 1024, disableReasoning: true, reasoningEffort: undefined },
      'liquid/lfm-3-1.7b:free': { maxCompletionTokens: 1024, disableReasoning: false, reasoningEffort: 'low' },
    } as const;
    const config = modelConfig[model as keyof typeof modelConfig];
    const compactJsonInstruction = 'Devolvé SOLO JSON válido. No escribas explicaciones fuera del JSON. Usá exactamente los datos entregados. Formato: {"pair":"...","signal":"BUY|SELL|WAIT","reason":"...","entry":number|null,"tp":number|null,"sl":number|null}';
    const requestBodyFor = (maxCompletionTokens: number) => JSON.stringify({
      model,
      messages: [
        { role: 'system', content: compactJsonInstruction },
        { role: 'user', content: question },
      ],
      temperature: 0.1,
      max_completion_tokens: maxCompletionTokens,
      stream: false,
      provider: { allow_fallbacks: true, sort: 'throughput' },
      ...(config.disableReasoning ? { reasoning: { effort: 'none', exclude: true } } : config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
    });

    let lastError = '';
    let requestMaxCompletionTokens: number = config.maxCompletionTokens;
    for (let attempt = 0; attempt < 4; attempt++) {
      const response = await openRouterFetch(`${OPENROUTER_API_URL}/chat/completions`, key, {
        method: 'POST',
        body: requestBodyFor(requestMaxCompletionTokens),
      });
      const body = await response.text();

      if (response.ok) {
        try {
          const answer = extractOpenRouterAnswer(body);
          if (answer) return answer;
          lastError = 'OpenRouter devolvió una respuesta vacía.';
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('OpenRouter devolvió una respuesta vacía')) {
            lastError = error.message;
          } else {
            throw new Error('OpenRouter devolvió una respuesta JSON inválida.');
          }
        }

        if (choiceFinishReason(body) === 'length' && requestMaxCompletionTokens < 2048) {
          requestMaxCompletionTokens = Math.min(2048, requestMaxCompletionTokens * 2);
          continue;
        }
        if (attempt < 3) {
          await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
          continue;
        }
        throw new Error(lastError);
      }

      let errorMetadata: { limit_source?: string } | undefined;
      try {
        const parsed = JSON.parse(body) as { error?: { metadata?: { limit_source?: string } } };
        errorMetadata = parsed.error?.metadata;
      } catch {}

      lastError = `OpenRouter rechazó la consulta (${response.status}): ${parseOpenRouterError(response.status, body)}`;

      const retryable402InFlight = response.status === 402 && errorMetadata?.limit_source === 'openrouter_in_flight_budget';
      const retryable402Cost = response.status === 402 && errorMetadata?.limit_source !== 'openrouter_in_flight_budget';
      const retryable429 = response.status === 429;
      const retryable5xx = [500, 502, 503, 504].includes(response.status);
      if (retryable402Cost) {
        if (requestMaxCompletionTokens > 256) {
          requestMaxCompletionTokens = 256;
          continue;
        }
        break;
      }

      if (!(retryable402InFlight || retryable429 || retryable5xx) || attempt === 3) break;

      const delay = retryDelaySeconds(response.headers, attempt);
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
    }

    throw new Error(lastError);
  });
}
