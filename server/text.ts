import { decodeHTML } from 'entities';

const NOISE_PATTERNS = [
  /(?:✅|📲|➡️)?\s*(?:Clique aqui para )?seguir o canal do g1[^\n.!?]{0,80}?(?:WhatsApp|Telegram)\.?\s*/gi,
  /(?:✅|📲)\s*Siga o canal[^\n.!?]{0,120}?(?:WhatsApp|Telegram|Instagram|Facebook)\s*(?:[A-ZÁÉÍÓÚÂÊÔÃÕÇ][A-ZÁÉÍÓÚÂÊÔÃÕÇ' -]{1,50}:)?/gi,
  /Siga o canal de notícias[^\n.!?]{0,100}?(?:WhatsApp|Telegram)\s*(?:[A-ZÁÉÍÓÚÂÊÔÃÕÇ][A-ZÁÉÍÓÚÂÊÔÃÕÇ' -]{1,50}:)?/gi,
  /Clique aqui e entre no grupo do WhatsApp[\s\S]*/gi,
  /LEIA MAIS:[\s\S]*/gi,
  /➡️\s*VEJA O EDITAL COMPLETO[\s\S]*/gi,
  /Leia mais[\s\S]*/gi,
  /Veja mais notícias[\s\S]*/gi,
  /Assista aos vídeos[\s\S]*/gi,
  /📲[\s\S]*/g,
];

const MOJIBAKE = /\uFFFD|Ã[\u0080-\u00BF]|Â[\u0080-\u00BF ]|â€|â€™|â€œ|â€"|ðŸ|âs\b/;

export function hasBrokenEncoding(value: string): boolean {
  return MOJIBAKE.test(value);
}

const PORTUGUESE_WORD =
  '(?:que|não|nao|para|uma|como|dos|das|pelo|pela|são|sao|está|esta|também|tambem|disse|governo|hoje|quando|porque|sobre|entre|mais|anos|ainda|segundo|presidente|depois|contra|desde|durante|apenas|muito|pode|deve|será|sera|foi|tem|vão|vao)';

const ENGLISH_WORD =
  '(?:the|and|that|with|from|have|this|was|are|for|after|their|would|about|said|says|will|has|been|into|over|than|its|not|against|expected|while|others|some|think|should|could|which|were|being|through|under|between|before|where|what|when|your|they|them|his|her|she|who)';

function countWords(sample: string, source: string): number {
  return sample.match(new RegExp(`\\b${source}\\b`, 'gi'))?.length ?? 0;
}

/** Feed text we can show without a translation step. */
export function looksPortuguese(value: string): boolean {
  const sample = value.slice(0, 800);
  const accents = sample.match(/[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/g)?.length ?? 0;
  const portuguese = countWords(sample, PORTUGUESE_WORD);
  const english = countWords(sample, ENGLISH_WORD);
  if (english >= 2 && english > portuguese) {
    return false;
  }
  if (portuguese === 0 && accents === 0 && english >= 1) {
    return false;
  }
  return portuguese > 0 || accents > 0;
}

export function stripHtml(value: string): string {
  return decodeHTML(
    value
      .replace(/\uFFFD+/g, ' ')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<img[\s\S]*?>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\uFFFD+/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function cleanArticleText(value: string): string {
  let text = stripHtml(value);
  for (const pattern of NOISE_PATTERNS) {
    text = text.replace(pattern, ' ');
  }
  return text
    .replace(/\uFFFD+/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function titlePieces(title: string): string[] {
  return title
    .split(' - ')
    .map((part) => part.trim())
    .filter((part) => part.length >= 3);
}

function headlineCore(title: string): string {
  const pieces = titlePieces(title);
  if (pieces.length > 1 && (pieces[0]?.length ?? 0) > 20) {
    return pieces[0] ?? title.trim();
  }
  return title.trim();
}

function comparable(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipSentence(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  const cut = value.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > 80 ? cut.slice(0, space) : cut).trim();
}

type FeedCopyOptions = {
  /** Reject a dek that is too short to explain the story on its own. */
  minBodyChars?: number;
  briefingSentences?: number;
};

/**
 * Turn a raw feed blob into a short briefing plus extra bullets.
 * Drops the headline when it is pasted again, and drops repeated sentences.
 * Returns null when the text is broken, not Portuguese, or only the title.
 */
export function readableFeedCopy(
  title: string,
  text: string,
  options: FeedCopyOptions = {},
): { briefing: string; bullets: string[] } | null {
  const blob = `${title}\n${text}`;
  if (hasBrokenEncoding(blob) || !looksPortuguese(blob)) {
    return null;
  }

  const titleNorm = comparable(headlineCore(title));
  let source = text;
  for (const piece of titlePieces(title)) {
    if (piece.length >= 8) {
      source = source.split(piece).join('\n');
    }
  }
  source = source.replace(/\b(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+){1,3}\b/gi, '\n');
  if (comparable(source).length < 40) {
    return null;
  }
  const rough = source
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length >= 40);

  const sentences: string[] = [];
  const norms: string[] = [];
  for (const sentence of rough) {
    const norm = comparable(sentence);
    if (
      norm.length < 30 ||
      /acessos por dia|conteudo exclusivo|faca login|assine a|newsletter|nao e assinante/.test(norm) ||
      /(?:us\$|r\$|€)\s*\.?$/i.test(sentence.trim())
    ) {
      continue;
    }
    if (
      titleNorm &&
      (norm === titleNorm || (norm.startsWith(titleNorm) && norm.length < titleNorm.length + 25))
    ) {
      continue;
    }
    if (norms.some((previous) => previous.includes(norm) || norm.includes(previous))) {
      continue;
    }
    norms.push(norm);
    const finished = /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
    sentences.push(finished);
    if (sentences.length >= 8) {
      break;
    }
  }

  const minBodyChars = options.minBodyChars ?? 0;
  const briefingCount = options.briefingSentences ?? 2;
  const body = sentences.join(' ');
  const explainsTheStory = sentences.length >= 2 || body.length >= 320;
  if (sentences.length === 0 || body.length < minBodyChars || !explainsTheStory) {
    return null;
  }

  const briefing = sentences
    .slice(0, briefingCount)
    .join('\n\n')
    .slice(0, briefingCount > 2 ? 1500 : 900);
  const bullets = sentences
    .slice(briefingCount, briefingCount + 3)
    .map((sentence) => clipSentence(sentence, 220));
  return { briefing, bullets };
}

/** Enough prose to follow the story without opening the original page. */
export function informativeFeedCopy(
  title: string,
  text: string,
): { briefing: string; bullets: string[] } | null {
  return readableFeedCopy(title, text, { minBodyChars: 320, briefingSentences: 4 });
}

export function extractLeadNumbers(text: string): string[] {
  const lead = text.slice(0, 800);
  const matches = lead.match(/\d+(?:[.,]\d+)?%?/g) ?? [];
  const unique = new Set(matches.map((item) => item.replace(/\.$/, '')));
  return [...unique].filter((item) => item.length >= 2 || Number(item) >= 10);
}

export function missingNumbers(leadNumbers: string[], summaryText: string): string[] {
  const normalizedSummary = summaryText.replace(/\s+/g, ' ');
  return leadNumbers.filter((number) => !normalizedSummary.includes(number));
}

const STOPWORDS = new Set([
  'a', 'o', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na',
  'nos', 'nas', 'e', 'ou', 'para', 'por', 'com', 'sem', 'ao', 'aos', 'the', 'and',
  'of', 'in', 'on', 'to', 'for', 'after', 'over', 'new', 'says',
]);

export function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((token) => token.length > 2 && !STOPWORDS.has(token)),
  );
}

export function titleSimilarity(left: string, right: string): number {
  const a = titleTokens(left);
  const b = titleTokens(right);
  if (a.size === 0 || b.size === 0) {
    return 0;
  }

  let overlap = 0;
  for (const token of a) {
    if (b.has(token)) {
      overlap += 1;
    }
  }

  const union = new Set([...a, ...b]).size;
  return overlap / union;
}
