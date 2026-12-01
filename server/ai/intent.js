/**
 * Lightweight intent detection for the Copilot. It decides whether a question can be answered
 * instantly from metadata, whether it really asks for data/a query, or needs the language model.
 *
 * Design rule: only answer instantly when we are SURE what is being asked. Anything ambiguous goes
 * to the model (with the schema as context) instead of returning a confident but wrong canned answer.
 */

/* ------------------------------------------------------------------ name matching */

function splitName(name) {
  return String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase -> camel Case
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const singular = w => {
  if (w.length > 3 && /ies$/.test(w)) return w.slice(0, -3) + 'y';
  if (w.length > 3 && /(x|ch|sh|ss|s)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 2 && /[^s]s$/.test(w)) return w.slice(0, -1);
  return w;
};
const plural = w => (/[^aeiou]y$/.test(w) ? w.slice(0, -1) + 'ies' : /(x|ch|sh|s)$/.test(w) ? w + 'es' : w + 's');

/** All phrases a person might use for a table/column name ("order_items" -> "order items", "order item", ...). */
export function nameVariants(name) {
  let tokens = splitName(name);
  if (tokens.length > 1 && ['tbl', 'tb', 't', 'dim', 'fact'].includes(tokens[0])) tokens = tokens.slice(1);
  if (!tokens.length) return [];
  const head = tokens.slice(0, -1).join(' ');
  const last = tokens[tokens.length - 1];
  const join = w => (head ? `${head} ${w}` : w);
  return [...new Set([join(last), join(singular(last)), join(plural(singular(last)))])];
}

const normalizeText = text => ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

const containsPhrase = (haystack, phrase) => phrase.length >= 3 && haystack.includes(` ${phrase} `);

/**
 * Tables the question explicitly names (whole-word match, singular/plural aware).
 * Longer names claim their words first, so "order items" does not also select "orders".
 */
export function tablesMentioned(text, schema) {
  let hay = normalizeText(text);
  const candidates = (schema?.tables || []).map(t => ({ t, variants: nameVariants(t.name).sort((a, b) => b.length - a.length) }));
  const found = new Set();
  for (const { t, variants } of [...candidates].sort((a, b) => (b.variants[0]?.length || 0) - (a.variants[0]?.length || 0))) {
    const hit = variants.find(v => containsPhrase(hay, v));
    if (hit) {
      found.add(t);
      hay = hay.replace(` ${hit} `, ' _ ');
    }
  }
  return (schema?.tables || []).filter(t => found.has(t));
}

const GENERIC_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'which', 'how', 'many', 'much', 'are', 'there', 'show', 'list',
  'all', 'any', 'get', 'give', 'tell', 'about', 'database', 'table', 'tables', 'column', 'columns', 'have', 'has', 'does', 'can'
]);

/**
 * Ranks tables by relevance to a question: explicit table names first, then column names and
 * partial name overlap. Used to decide which tables are shown to the model in full detail.
 */
export function rankTables(text, schema, limit = 6) {
  const hay = normalizeText(text);
  const qWords = new Set(hay.trim().split(' ').filter(w => w.length >= 3 && !GENERIC_WORDS.has(w)).flatMap(w => [w, singular(w)]));
  const scored = [];
  for (const t of schema?.tables || []) {
    let score = 0;
    if (nameVariants(t.name).some(v => containsPhrase(hay, v))) score += 20;
    for (const tok of splitName(t.name)) if (tok.length >= 3 && (qWords.has(tok) || qWords.has(singular(tok)))) score += 4;
    for (const c of t.columns || []) {
      if (nameVariants(c.name).some(v => containsPhrase(hay, v))) score += 3;
    }
    if (score > 0) scored.push({ table: t, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit).map(s => s.table);
}

/* ------------------------------------------------------------------ intent */

const DATA_VERBS = /\b(query|sql|json|select|fetch|retrieve|count|how many|number of|top \d+|first \d+|last \d+|latest|preview|sample (data|rows|records|documents)|show me (the )?(rows|records|documents|data|entries)|list (all |the )?(rows|records|documents|entries))\b/;
const CONDITIONAL = /\b(where|whose|having|status|between|older|newer|greater|less|more than|fewer|equal|contains|starts|ends|group|average|avg|sum|total|max|min|per|each|sorted|order by|descending|ascending|distinct|duplicate|highest|lowest|biggest|smallest|most|least|oldest|newest|recent|last (week|month|year|day)|today|yesterday)\b|[=<>]/;
// Words that make a "what is / about" question analytical rather than a plain description request
const ANALYTICAL = /\b(how|why|should|improve|optimi[sz]e|compare|difference|best|better|recommend|average|avg|sum|total|max|min|most|least|highest|lowest|per|each|group|trend|percent|percentage|ratio)\b|[=<>]/;

const WRITE_VERBS = /\b(insert|update|delete|drop|alter|truncate|create (table|index)|add (a )?(column|index)|remove|rename)\b/;

/**
 * @returns {{intent: string, tables: object[], needsModel: boolean}}
 *  intent: data | describe | health | findings | relations | stats | overview | general
 */
export function classifyIntent(message, schema) {
  const t = String(message || '').toLowerCase().trim();
  const tables = tablesMentioned(t, schema);

  const asksData = DATA_VERBS.test(t) || (/\b(show|give me|get me|which|who|list|display)\b/.test(t) && CONDITIONAL.test(t));
  if (asksData && tables.length > 0) {
    // Only a plain "count X" / "show X" is answered instantly. Filters, aggregates, joins -> model.
    const plain = !CONDITIONAL.test(t.replace(/\b(count|how many|number of)\b/g, '')) && tables.length === 1 && !WRITE_VERBS.test(t);
    return { intent: 'data', tables, needsModel: !plain };
  }

  // Health score: only when the user means the database's overall health, not a "rating"/"score" column
  if (/\bhealth\b|\boverall (score|grade|rating)\b|\b(database|schema|my|our|the) (score|grade)\b|\bwhat('s| is) (the |my |our )?(score|grade)\b/.test(t) && !ANALYTICAL.test(t.replace(/\bhealth\b/g, ''))) {
    return { intent: 'health', tables, needsModel: false };
  }

  if (/\b(findings?|issues?|flaws?|problems?|risks?|vulnerab\w*|critical|open items?)\b/.test(t) && !/\b(how|why|should|can|could|improve|recommend|fix)\b/.test(t) && tables.length === 0) {
    return { intent: 'findings', tables, needsModel: false };
  }

  if (/\b(how many|number of|count of|total (number )?of)\s+(tables|collections|columns|fields|indexes|indices|relationships|foreign keys|rows|records|documents)\b/.test(t) && tables.length === 0) {
    return { intent: 'stats', tables, needsModel: false };
  }

  if (/\b(relation\w*|foreign keys?|joins?|erd|diagram|linked|references)\b/.test(t) && !/\b(how|why|should|improve)\b/.test(t) && tables.length === 0) {
    return { intent: 'relations', tables, needsModel: false };
  }

  if (
    tables.length > 0 &&
    /\b(describe|columns?|fields?|structure|schema|what is|what are|what does|store|stores|contain|contains|hold|holds|tell me about|about|keys?|indexes|indices)\b/.test(t) &&
    !ANALYTICAL.test(t) &&
    !WRITE_VERBS.test(t)
  ) {
    return { intent: 'describe', tables, needsModel: false };
  }

  if (/^(hi|hello|hey|help|overview|summary|summarize|what tables|list (the )?(tables|collections)|show (the )?(tables|collections)|what('s| is) in (this|the) database)\b/.test(t) && t.split(/\s+/).length <= 6) {
    return { intent: 'overview', tables, needsModel: false };
  }
  return { intent: 'general', tables, needsModel: true };
}

/** True when the user actually wants a runnable query/code back. */
export function wantsQuery(message) {
  const t = String(message || '').toLowerCase();
  return DATA_VERBS.test(t) || (/\b(show|give me|get me|which|who|list|display|find)\b/.test(t) && CONDITIONAL.test(t));
}
