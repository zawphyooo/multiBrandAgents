// Short, free (no model call) run titles derived from the task, plus the validation used when a run is renamed.
// Pure: no I/O, so tests and the runner share it.
export const TITLE_MAX = 60;
export const TITLE_WORDS = 8;
export const RENAME_MAX = 120;

const FLUFF_PREFIX = /^(?:(?:hey|hi|hello)[ ,]+)?(?:(?:please|kindly)[ ,]+)?(?:(?:i(?:'d| would)? (?:want|need|would like|like|wish) (?:you )?to|i(?:'d| would) like you to|can you|could you|would you|help me(?: to)?|let's|let us|we need to|we want to)[ ,]+)?(?:(?:please|kindly)[ ,]+)?/i;
const VERBS = 'do|perform|run|conduct|study|plan|review|write|draft|create|design|build|implement|analy[sz]e|audit|investigate|evaluate|assess|compare|refactor|migrate|fix|improve|redesign|propose|produce|prepare|outline|document|find|check|make|add|update|explain|summari[sz]e|research|examine|inspect|extend|develop|define|sketch|map|test|verify|validate';
const IMPERATIVE = new RegExp(`\\b(?:${VERBS})\\b`, 'i');
const LEAD_VERB = new RegExp(`^(?:do|perform|run|conduct|make|carry out|give me|take)\\s+(?:an?|the|some)?\\s*`, 'i');
const STOP_TRAIL = /\b(?:and|or|but|with|that|which|to|into|for|of|the|a|an|in|on|by|so|then|from|as|using)$/i;

const clip = text => {
  const words = text.split(/\s+/).filter(Boolean).slice(0, TITLE_WORDS);
  let out = words.join(' ');
  while (out.length > TITLE_MAX && words.length > 1) { words.pop(); out = words.join(' '); }
  if (out.length > TITLE_MAX) out = out.slice(0, TITLE_MAX).trim();
  let tail = out.split(' ');
  while (tail.length > 1 && STOP_TRAIL.test(tail.at(-1))) tail = tail.slice(0, -1);
  return tail.join(' ').replace(/[\s,;:.\-–—(]+$/, '');
};
const upFirst = text => (text ? text[0].toUpperCase() + text.slice(1) : text);
const clean = text => String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[`*_#>]+/g, '').replace(/\s+/g, ' ').trim();

/** The first Markdown heading of a document, or ''. */
export function firstHeading(text) {
  const match = String(text ?? '').match(/^#{1,6}\s+(.+)$/m);
  return match ? clean(match[1]) : '';
}

function subjectOf(text) {
  const acronym = text.slice(0, 600).match(/\(([A-Z][A-Z0-9]{1,5})\)/);
  if (acronym) return acronym[1];
  const slug = text.slice(0, 800).match(/\b([a-z0-9]+(?:-[a-z0-9]+){2,})\b/);
  return slug ? slug[1] : '';
}

/**
 * deriveRunTitle({ prompt, sourceText, sourceName }) -> a title of at most 8 words / 60 characters.
 * An existing plan uses its first heading (else its file name); a task prompt loses role preambles ("You are the lead ...
 * for ..."), politeness and "do a" fluff, and prefers the first imperative clause. Never returns an empty string.
 */
export function deriveRunTitle({ prompt = '', sourceText = '', sourceName = '' } = {}) {
  if (sourceText || sourceName) {
    const heading = firstHeading(sourceText) || clean(sourceName).replace(/\.(md|markdown|txt)$/i, '') || clean(String(sourceText).split('\n')[0]);
    if (heading) return clip(heading);
  }
  const text = clean(prompt);
  if (!text) return 'Untitled run';
  const subject = subjectOf(text);

  // "... write an implementation plan for the next iteration" -> "Next-iteration plan for <subject>".
  const planFor = text.match(/\b(?:write|create|produce|draft|prepare)\s+an?\s+(?:[\w-]+\s+){0,2}?plan\s+for\s+(?:the\s+)?([a-z][a-z -]{2,30}?)(?=[.,;:)]|\s+(?:and|that|which|with|in|on|using)\b|$)/i);
  if (planFor && subject) {
    const target = planFor[1].trim().split(/\s+/);
    return clip(`${upFirst(target.length <= 2 ? target.join('-') : target.join(' '))} plan for ${subject}`);
  }

  // Drop the role preamble sentence ("You are the lead ... for ...").
  let body = text;
  const role = body.match(/^(?:you are|you're|act as|as)\s+(?:the |an? )?[^.!?]*?(?:[.!?]\s+|$)/i);
  if (role) body = body.slice(role[0].length).trim() || body;
  body = body.replace(FLUFF_PREFIX, '').trim();

  // The first imperative clause.
  const sentences = body.split(/(?<=[.!?:])\s+|\s+[-–—]\s+/).filter(Boolean);
  const clause = sentences.find(sentence => new RegExp(`^(?:${VERBS})\\b`, 'i').test(sentence.replace(FLUFF_PREFIX, ''))) ?? sentences[0] ?? body;
  let phrase = clause.replace(FLUFF_PREFIX, '').trim().replace(/[.!?:]+$/, '');

  // "Plan a redesign of the X into Y" -> "X redesign plan".
  const planA = phrase.match(/^(?:plan|propose|outline|design)\s+(?:an?\s+|the\s+)?([a-z-]+)\s+of\s+(?:the\s+)?(.+?)(?:\s+(?:into|to|so|for|using|with|that)\b.*)?$/i);
  if (planA) return clip(`${subject ? phrase.includes(subject) ? `${subject} ${planA[2].replace(/^.*?\([A-Z0-9]+\)\s*/, '')}` : planA[2] : planA[2]} ${planA[1]} plan`.replace(/\s+/g, ' '));

  phrase = phrase.replace(LEAD_VERB, '').replace(/^(?:initial|first|quick|full|thorough)\s+/i, '');
  phrase = phrase.replace(/^(?:the\s+)?(?:current\s+)?/i, '');
  // Cut at the first subordinate clause so the head phrase stays short.
  phrase = phrase.split(/\s+(?:and|that|which|so that|while|because|then)\s+/i)[0];
  phrase = phrase.split(/[,;]\s*/)[0] || phrase;
  phrase = phrase.replace(/\s+of\s+the\s+\w+$/i, '');
  const phase = /\bplan\b/i.test(text) ? text.match(/\bphase \d+\b/i) : null;
  if (phase && !/phase/i.test(phrase)) {
    const head = subject && !phrase.includes(subject) ? `${subject} ${phrase}` : phrase;
    return upFirst(`${clip(head.split(/\s+/).slice(0, 4).join(' '))} + ${phase[0].replace(/^p/, 'P')} plan`);
  }
  const withSubject = subject && !phrase.includes(subject) ? `${subject} ${phrase}` : phrase;
  return upFirst(clip(withSubject)) || 'Untitled run';
}

/** Validates a user-supplied title: a trimmed string of 1-120 characters without control characters. */
export function validateRename(value) {
  if (typeof value !== 'string') throw new Error('Title must be text.');
  const title = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('Title cannot be empty.');
  if (title.length > RENAME_MAX) throw new Error(`Title can be at most ${RENAME_MAX} characters.`);
  return title;
}
