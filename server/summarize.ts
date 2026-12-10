import { NEWS_TOPICS, type GlossaryTerm, type NewsItem, type NewsTopic } from '../src/types/news.js';
import { getGeminiConfig } from './env.js';
import {
  enqueueGemini,
  isGeminiModelRateLimited,
  markGeminiModelRateLimited,
} from './geminiQueue.js';
import type { ArticleCluster } from './cluster.js';
import { heuristicScore, longestText } from './cluster.js';
import { extractLeadNumbers, hasBrokenEncoding, looksPortuguese, missingNumbers, readableFeedCopy } from './text.js';

export class GeminiUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeminiUnavailableError';
  }
}

export function isGeminiUnavailableError(error: unknown): boolean {
  return error instanceof GeminiUnavailableError;
}

type ModelSummary = {
  keep: boolean;
  title: string;
  briefing: string;
  bullets: string[];
  whyItMatters: string;
  terms: GlossaryTerm[];
  topic: NewsTopic;
  importance: number;
  ongoing: boolean;
};

const SYSTEM_PROMPT = `Briefing em português do Brasil, factual e denso.

keep true só se importa para alguém bem informado (política, guerra, economia, ciência, tech, mundo, Canadá/imigração/custos, Bitcoin/BTC, FIIs da carteira). keep false para crime local, fofoca, esporte, trânsito e clima cotidiano.
Não invente fatos. Preserve nomes, números, datas e consequências do texto.
JSON somente: keep, title, briefing (2-3 parágrafos curtos separados por \\n\\n), bullets (4-6), whyItMatters, terms (0-5 {term, explanation}), topic (politica|conflitos|economia|tecnologia|ciencia|mundo|canada|btc|fiis), importance (1-5), ongoing.`;

function parseTerms(raw: unknown): GlossaryTerm[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }
      const record = item as { term?: unknown; explanation?: unknown };
      const term = String(record.term ?? '').trim();
      const explanation = String(record.explanation ?? '').trim();
      if (term.length < 2 || explanation.length < 12) {
        return null;
      }
      return { term, explanation };
    })
    .filter((item): item is GlossaryTerm => item !== null)
    .slice(0, 5);
}

function parseModelJson(raw: string): ModelSummary | null {
  const trimmed = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '');
  try {
    const parsed = JSON.parse(trimmed) as Partial<ModelSummary>;
    if (typeof parsed.keep !== 'boolean') {
      return null;
    }
    if (!parsed.keep) {
      return {
        keep: false,
        title: '',
        briefing: '',
        bullets: [],
        whyItMatters: '',
        terms: [],
        topic: 'mundo',
        importance: 1,
        ongoing: false,
      };
    }

    const topic = NEWS_TOPICS.includes(parsed.topic as NewsTopic)
      ? (parsed.topic as NewsTopic)
      : 'mundo';
    const bullets = Array.isArray(parsed.bullets)
      ? parsed.bullets.map(String).filter(Boolean).slice(0, 6)
      : [];
    const briefing = String(parsed.briefing ?? '').trim();

    if (!parsed.title || !briefing || bullets.length === 0 || !parsed.whyItMatters) {
      return null;
    }

    const importance = Math.min(5, Math.max(1, Number(parsed.importance) || 3));
    return {
      keep: true,
      title: String(parsed.title),
      briefing,
      bullets,
      whyItMatters: String(parsed.whyItMatters),
      terms: parseTerms(parsed.terms),
      topic,
      importance,
      ongoing: Boolean(parsed.ongoing),
    };
  } catch {
    return null;
  }
}

class GeminiModelError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = 'GeminiModelError';
    this.status = status;
    this.retryable = retryable;
  }
}

async function callGeminiWithModel(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(`${endpoint}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        maxOutputTokens: 1200,
      },
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    if (
      response.status === 429 ||
      /RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(body)
    ) {
      throw new GeminiModelError(
        `Cota do Gemini esgotada (${response.status})`,
        response.status,
        true,
      );
    }
    if (response.status === 401) {
      // Bad key affects every model — stop the chain.
      throw new GeminiUnavailableError(`Gemini recusou a chave (${response.status})`);
    }
    if (response.status === 403 || response.status === 404) {
      // Model-specific access/name issues — try the next fallback.
      throw new GeminiModelError(
        `Gemini modelo ${model} indisponível (${response.status})`,
        response.status,
        true,
      );
    }
    throw new GeminiModelError(
      `Gemini recusou a chamada (${response.status})`,
      response.status,
      response.status >= 500,
    );
  }

  const payload = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
  if (!text) {
    throw new GeminiModelError('Gemini devolveu resposta vazia', 200, true);
  }
  return text;
}

async function callGeminiOnce(prompt: string): Promise<string> {
  const { apiKey, models } = getGeminiConfig();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY ausente no arquivo .env');
  }

  let lastRetryable: Error | null = null;
  let attempted = 0;

  for (const model of models) {
    if (isGeminiModelRateLimited(model)) {
      console.warn(`Gemini ${model} em cooldown; pulando.`);
      continue;
    }

    attempted += 1;
    try {
      const text = await callGeminiWithModel(apiKey, model, prompt);
      if (model !== models[0]) {
        console.warn(`Gemini fallback ok: ${model}`);
      }
      return text;
    } catch (error) {
      if (error instanceof GeminiUnavailableError) {
        throw error;
      }
      if (error instanceof GeminiModelError && error.retryable) {
        markGeminiModelRateLimited(model);
        console.warn(`Gemini ${model} falhou (${error.message}); tentando próximo modelo.`);
        lastRetryable = error;
        continue;
      }
      throw error;
    }
  }

  if (attempted === 0) {
    throw new GeminiUnavailableError(
      'Cota do Gemini esgotada em todos os modelos (cooldown)',
    );
  }

  throw new GeminiUnavailableError(
    lastRetryable?.message ??
      'Cota do Gemini esgotada em todos os modelos (429)',
  );
}

function callGemini(prompt: string): Promise<string> {
  return enqueueGemini(() => callGeminiOnce(prompt));
}

function buildPrompt(cluster: ArticleCluster): string {
  const article = longestText(cluster);
  const sources = cluster.articles
    .slice(0, 3)
    .map((item) => `${item.outlet}: ${item.url}`)
    .join('\n');

  return [
    `Título: ${article.title}`,
    `Publicado: ${article.publishedAt}`,
    `Fontes:\n${sources}`,
    `Texto:\n${article.text.slice(0, 4500)}`,
  ].join('\n\n');
}

export async function summarizeCluster(
  cluster: ArticleCluster,
  topicOverride?: NewsTopic,
): Promise<NewsItem | null> {
  const article = longestText(cluster);
  const leadNumbers = extractLeadNumbers(article.text);
  const parsed = parseModelJson(await callGemini(buildPrompt(cluster)));

  if (!parsed?.keep) {
    return null;
  }

  const summaryText = `${parsed.title} ${parsed.briefing} ${parsed.bullets.join(' ')} ${parsed.whyItMatters}`;
  // Skip a second Gemini round-trip; flag numbers instead of burning another RPM.
  const numbersUnverified = missingNumbers(leadNumbers, summaryText).length > 0;

  const topic =
    topicOverride && NEWS_TOPICS.includes(topicOverride)
      ? topicOverride
      : NEWS_TOPICS.includes(parsed.topic as NewsTopic)
        ? (parsed.topic as NewsTopic)
        : 'mundo';

  return {
    id: cluster.id,
    title: parsed.title,
    briefing: parsed.briefing,
    bullets: parsed.bullets,
    whyItMatters: parsed.whyItMatters,
    terms: parsed.terms,
    ongoing: parsed.ongoing,
    topic,
    importance: parsed.importance,
    publishedAt: article.publishedAt,
    sources: cluster.articles.map((item) => ({ outlet: item.outlet, url: item.url })),
    numbersUnverified,
  };
}

export const FEED_DRAFT_NOTE =
  'Texto do feed, sem resumo da IA. Confira a matéria original para o contexto completo.';

export function isFeedDraftItem(item: Pick<NewsItem, 'whyItMatters'>): boolean {
  return item.whyItMatters.includes('Texto do feed, sem resumo da IA');
}

function titleCore(title: string): string {
  const [head] = title.split(' - ');
  const core = head?.trim() ?? title.trim();
  return core.length > 20 ? core : title.trim();
}

/** Feed item with a readable Portuguese body. Null when the cluster is broken or in another language. */
export function draftFromCluster(
  cluster: ArticleCluster,
  topic: NewsTopic,
  allowTitleOnly = false,
): NewsItem | null {
  const article = longestText(cluster);
  const copy = readableFeedCopy(article.title, article.text);
  const fallback =
    !copy && allowTitleOnly && !hasBrokenEncoding(article.title) && looksPortuguese(article.title)
      ? { briefing: titleCore(article.title), bullets: [] as string[] }
      : null;
  const chosen = copy ?? fallback;
  if (!chosen) {
    return null;
  }

  return {
    id: cluster.id,
    title: article.title,
    briefing: chosen.briefing,
    bullets: chosen.bullets,
    whyItMatters: FEED_DRAFT_NOTE,
    topic,
    importance: Math.min(5, Math.max(1, heuristicScore(article))),
    publishedAt: article.publishedAt,
    sources: cluster.articles.map((item) => ({ outlet: item.outlet, url: item.url })),
    numbersUnverified: true,
    ongoing: topic === 'conflitos',
  };
}
