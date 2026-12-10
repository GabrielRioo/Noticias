import { cleanArticleText } from './text.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const FETCH_TIMEOUT_MS = 8_000;
const MAX_HTML_CHARS = 1_200_000;
const MAX_CONCURRENT_READS = 4;

const BOILERPLATE =
  /cookie|newsletter|assine|inscreva-se|compartilh|todos os direitos|publicidade|leia mais|veja também|siga o canal|whatsapp|telegram|\(foto\s*:|\(crédito|\(imagem\s*:/i;

type Page = {
  finalUrl: string;
  body: string;
};

let activeReads = 0;
const readWaiters: Array<() => void> = [];

function googleNewsToken(pageUrl: string): string | null {
  try {
    const parsed = new URL(pageUrl);
    if (!parsed.hostname.endsWith('news.google.com')) {
      return null;
    }
    return parsed.pathname.match(/\/(?:rss\/)?articles\/([^/?]+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function fetchPage(pageUrl: string): Promise<Page | null> {
  try {
    const response = await fetch(pageUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      if (response.status === 429) {
        console.warn('Google Notícias limitou a leitura da matéria agora');
      }
      return null;
    }
    const body = (await response.text()).slice(0, MAX_HTML_CHARS);
    return { finalUrl: response.url || pageUrl, body };
  } catch (error) {
    console.warn(`Página indisponível: ${pageUrl}`, error instanceof Error ? error.message : error);
    return null;
  }
}

function publisherFromBatch(raw: string): string | null {
  const match = raw.match(/https?:\/\/[^"\\]+/);
  if (!match?.[0]) {
    return null;
  }
  try {
    const url = new URL(match[0]);
    if (url.protocol !== 'https:' || url.hostname.endsWith('google.com')) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** Google News RSS links are wrappers. Resolve them to the publisher URL. */
async function resolvePublisherUrl(pageUrl: string): Promise<string | null> {
  const token = googleNewsToken(pageUrl);
  if (!token) {
    return pageUrl;
  }

  const splash = await fetchPage(`https://news.google.com/articles/${token}`);
  const signature = splash?.body.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const timestamp = splash?.body.match(/data-n-a-ts="([^"]+)"/)?.[1];
  if (!splash || !signature || !timestamp) {
    console.warn('Google Notícias sem assinatura da matéria');
    return null;
  }

  const inner = [
    'garturlreq',
    [
      ['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1],
      'X',
      'X',
      1,
      [1, 1, 1],
      1,
      1,
      null,
      0,
      0,
      null,
      0,
    ],
    token,
    Number(timestamp),
    signature,
  ];
  const body = new URLSearchParams({
    'f.req': JSON.stringify([[['Fbv4je', JSON.stringify(inner), null, 'generic']]]),
  });

  try {
    const response = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': USER_AGENT,
      },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return null;
    }
    return publisherFromBatch(await response.text());
  } catch (error) {
    console.warn('Google Notícias não revelou a URL da fonte', error instanceof Error ? error.message : error);
    return null;
  }
}

function extractLead(html: string): string {
  const articles = [...html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map(
    (match) => match[1] ?? '',
  );
  const scope = articles.sort((left, right) => right.length - left.length)[0] ?? html;
  const paragraphs = [...scope.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => cleanArticleText(match[1] ?? ''))
    .filter((paragraph) => paragraph.length >= 80 && !BOILERPLATE.test(paragraph));

  return paragraphs.slice(0, 6).join('\n\n');
}

async function withReadSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeReads >= MAX_CONCURRENT_READS) {
    await new Promise<void>((resolve) => {
      readWaiters.push(resolve);
    });
  }
  activeReads += 1;
  try {
    return await task();
  } finally {
    activeReads -= 1;
    readWaiters.shift()?.();
  }
}

/** Lead paragraphs from the publisher page. Null when the page has no usable story. */
export function readArticleLead(pageUrl: string): Promise<{ url: string; text: string } | null> {
  return withReadSlot(async () => {
    const publisherUrl = await resolvePublisherUrl(pageUrl);
    if (!publisherUrl) {
      return null;
    }
    const page = await fetchPage(publisherUrl);
    if (!page) {
      return null;
    }
    const text = extractLead(page.body);
    if (text.length < 280) {
      return null;
    }
    return { url: publisherUrl, text };
  });
}
