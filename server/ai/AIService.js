import { OllamaClient } from './OllamaClient.js';
import { PIIMasker } from './PIIMasker.js';
import { VectorStore } from './VectorStore.js';
import { store } from '../db/store.js';
import { RuleBasedAssistant } from './RuleBasedAssistant.js';
import { classifyIntent, wantsQuery, rankTables } from './intent.js';
import { validateReadOnlySQL } from '../utils/sqlSecurity.js';

// In-memory vector store cache per workspace/project
const vectorStoreCache = new Map();

export class AIService {
  /**
   * Retrieves or builds RAG Vector Store index for project schema.
   */
  static async getVectorStore(projectId, schema) {
    let storeInstance = vectorStoreCache.get(projectId);
    if (!storeInstance) {
      storeInstance = new VectorStore();
      const settings = store.getSettings();
      await storeInstance.buildIndex(schema, {
        baseUrl: settings.ollamaBaseUrl
      });
      vectorStoreCache.set(projectId, storeInstance);
    }
    return storeInstance;
  }

  /**
   * Generates grounded summary of database architecture using Ollama or deterministic rule engine.
   */
  static async explainDatabase(schema) {
    const settings = store.getSettings();
    const tableSummaries = schema.tables.map(t => {
      const pks = t.primaryKey.join(', ') || 'none';
      const fks = t.foreignKeys.map(f => `${f.columnName} -> ${f.referencedTable}`).join(', ') || 'none';
      const colNames = t.columns.map(c => `${c.name} (${c.dataType})`).join(', ');
      return `- Table "${t.name}" (${t.rowCount} rows): Columns: [${colNames}]; PK: [${pks}]; FKs: [${fks}]`;
    }).join('\n');

    const prompt = `Analyze this database schema and provide an executive and architectural explanation.
Database Name: ${schema.databaseName}
Type: ${schema.databaseType}
Total Tables: ${schema.tables.length}
Total Estimated Rows: ${schema.summary.totalEstimatedRows}

Tables and schema:
${tableSummaries}

Provide:
1. Executive Domain Summary
2. Core Business Entities and their purpose
3. Key workflows enabled by this model
4. Notable architectural strengths or areas of improvement.`;

    try {
      const ollamaHealth = await OllamaClient.checkHealth(settings.ollamaBaseUrl);
      if (ollamaHealth.available) {
        const res = await OllamaClient.generate(prompt, {
          baseUrl: settings.ollamaBaseUrl,
          model: settings.ollamaModel,
          system: 'You are an expert senior database architect.'
        });
        return { explanation: res.response, provider: `Ollama (${settings.ollamaModel})` };
      }
    } catch (_err) {
      // Ollama not reachable, gracefully fallback to deterministic assessment
    }

    // Deterministic Rule Engine Fallback
    const tableCount = schema.tables.length;
    const tableNames = schema.tables.map(t => t.name.toLowerCase());

    let domain = 'General Relational Information System';
    if (tableNames.some(n => n.includes('order') || n.includes('product') || n.includes('cart'))) {
      domain = 'E-Commerce & Digital Merchandising Platform';
    } else if (tableNames.some(n => n.includes('patient') || n.includes('doctor') || n.includes('appointment'))) {
      domain = 'Healthcare Clinic & Electronic Health Records System';
    } else if (tableNames.some(n => n.includes('student') || n.includes('course') || n.includes('professor'))) {
      domain = 'Academic & Educational Administration Platform';
    }

    const text = `### Domain Assessment: ${domain}
This database is structured as a **${schema.databaseType.toUpperCase()}** schema named **"${schema.databaseName}"**, consisting of **${tableCount} tables** spanning **${schema.summary.totalColumns} columns** and **${schema.summary.totalEstimatedRows} total records**.

#### Core Entity Breakdown:
${schema.tables.map(t => `- **\`${t.name}\`** (${t.rowCount} rows): Primary key \`${t.primaryKey.join(', ') || 'None'}\` with ${t.columns.length} columns and ${t.foreignKeys.length} foreign key relationships.`).join('\n')}

#### Architectural Observations:
- **Relational Constraints**: Contains ${schema.summary.totalForeignKeys} foreign keys.
- **Indexes**: ${schema.summary.totalIndexes} active secondary indexes.
*(Note: Local Ollama AI daemon was offline; generated via DB Vision Deterministic Architecture Analyzer).*`;

    return { explanation: text, provider: 'Deterministic Rule Engine' };
  }

  /**
   * Evaluates if a query is within the scope of the loaded database dataset.
   */
  static isQueryBeyondDataset(query, schema) {
    if (!schema || schema.tables.length === 0) {
      return { isBeyond: true, matchedTables: [], reason: 'No database dataset is currently connected.' };
    }

    const lower = (query || '').toLowerCase().trim();

    const generalTriviaPatterns = [
      /\b(capital of|president of|prime minister|weather in|temperature in|forecast|recipe for|how to cook|how to bake)\b/i,
      /\b(tell me a joke|write a poem|write a song|write a story|sing a song|who won the|super bowl|world cup|olympics)\b/i,
      /\b(who is the president|who is elon musk|who is donald trump|who is barack obama|who is taylor swift)\b/i,
      /\b(translate (this|to)|french translation|spanish translation|german translation)\b/i,
      /\b(horoscope|zodiac sign|astrology|quantum physics|black hole theory|general relativity)\b/i,
      /\b(crypto prices?|bitcoin price today|ethereum forecast|stock market today)\b/i
    ];

    for (const pat of generalTriviaPatterns) {
      if (pat.test(lower)) {
        return {
          isBeyond: true,
          matchedTables: [],
          reason: 'The inquiry is asking for general world trivia, entertainment, or non-database knowledge.'
        };
      }
    }

    const matchedTables = schema.tables.filter(t => {
      const tName = t.name.toLowerCase();
      return lower.includes(tName);
    }).map(t => t.name);

    return {
      isBeyond: false,
      matchedTables
    };
  }

  /**
   * Schema text for the model. Every table/collection is listed (so it never invents names);
   * the tables relevant to the question are described in full (types, keys, indexes).
   */
  static buildSchemaSummary(schema, focusTables = [], isMongo = false) {
    if (!schema) return 'No schema connected.';
    const focus = new Set(focusTables.map(t => t.name));
    const label = isMongo ? 'Collection' : 'Table';
    const ordered = [...schema.tables.filter(t => focus.has(t.name)), ...schema.tables.filter(t => !focus.has(t.name))].slice(0, 60);
    const lines = [];

    for (const t of ordered) {
      const full = focus.has(t.name);
      const limit = full ? 60 : 12;
      const cols = (t.columns || []).slice(0, limit).map(c => (full ? `${c.name} ${c.dataType}${c.isPrimaryKey ? ' PK' : ''}${c.isNullable === false ? ' NOT NULL' : ''}` : c.name)).join(', ');
      const more = (t.columns || []).length > limit ? ', …' : '';
      let line = `${label} ${t.name} (${t.rowCount ?? 0} ${isMongo ? 'docs' : 'rows'}): ${cols}${more}`;
      if (full && !isMongo) {
        const fks = (t.foreignKeys || []).map(f => `${f.columnName}->${f.referencedTable}.${f.referencedColumn}`).join(', ');
        line += `\n  PK [${(t.primaryKey || []).join(', ') || 'none'}]; FK [${fks || 'none'}]`;
      }
      if (full && (t.indexes || []).length) {
        line += `\n  Indexes: ${t.indexes.slice(0, 10).map(i => `${i.name}(${(i.columns || []).join(', ')})${i.isUnique ? ' unique' : ''}`).join('; ')}`;
      }
      if (full) {
        const samples = (t.columns || []).filter(c => c.sampleValues?.length && !c.piiFlag).slice(0, 6).map(c => `${c.name}: ${c.sampleValues.slice(0, 3).map(v => JSON.stringify(v)).join(', ')}`);
        if (samples.length) line += `\n  Sample values - ${samples.join(' | ')}`;
      }
      lines.push(line);
    }
    if (schema.tables.length > ordered.length) lines.push(`…and ${schema.tables.length - ordered.length} more.`);
    return lines.join('\n');
  }

  /** Health score + open findings, so the model can answer "what should I fix?" from real data. */
  static buildFindingsContext(healthScore, findings = []) {
    const closed = ['APPLIED', 'REJECTED', 'DISMISSED', 'ACKNOWLEDGED'];
    const open = findings.filter(f => !closed.includes(f.status));
    const parts = [];
    if (healthScore?.overall != null) parts.push(`Latest health score: ${healthScore.overall}/100.`);
    if (open.length) {
      const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
      const top = [...open].sort((a, b) => (order[String(a.severity).toUpperCase()] ?? 9) - (order[String(b.severity).toUpperCase()] ?? 9)).slice(0, 8);
      parts.push(`Open findings (${open.length}; top ${top.length}):\n${top.map(f => `- [${f.severity}] ${f.title} (${f.databaseObject || 'n/a'})`).join('\n')}`);
    } else if (healthScore) {
      parts.push('There are no open findings.');
    }
    return parts.join('\n');
  }

  /** Tables a generated SQL statement reads from (FROM / JOIN), excluding CTE names. */
  static sqlTables(sql) {
    const ctes = new Set([...String(sql).matchAll(/\b([A-Za-z_][\w]*)\s+AS\s*\(/gi)].map(m => m[1].toLowerCase()));
    const names = [];
    for (const m of String(sql).matchAll(/\b(?:from|join)\s+([`"\[]?[\w$]+[`"\]]?(?:\s*\.\s*[`"\[]?[\w$]+[`"\]]?)*)/gi)) {
      if (/^[`"\[]?(information_schema|pg_catalog)/i.test(m[1])) continue;
      const last = m[1].split('.').pop().replace(/[`"\[\]\s]/g, '');
      if (last && !/^(sqlite_|pg_)/i.test(last) && !ctes.has(last.toLowerCase())) names.push(last);
    }
    return names;
  }

  /**
   * Copilot answer. Simple metadata questions are answered instantly without the model;
   * everything else goes to the local Ollama model (streamed when onToken is given).
   * Returns { content, provider, contextUsed, sqlGenerated? }.
   */
  static async chat(options, onToken, signal) {
    const { userMessage, schema, healthScore, findings = [], chatHistory = [] } = options;
    const settings = store.getSettings();
    const isMongo = schema?.databaseType === 'mongodb';

    const { intent, tables: mentioned, needsModel } = classifyIntent(userMessage, schema);

    // 1. Instant answers (no model, no waiting)
    if (!needsModel) {
      const ruled = RuleBasedAssistant.answer({ message: userMessage, schema, healthScore, findings, intent: { intent, tables: mentioned } });
      if (onToken) onToken(ruled.content);
      return { content: ruled.content, provider: 'DB Vision (instant answer)', contextUsed: ruled.contextUsed || [], ...(ruled.sqlGenerated ? { sqlGenerated: ruled.sqlGenerated } : {}) };
    }

    // Mask PII from the prompt if configured
    let safeMessage = userMessage;
    if (settings.maskPIIBeforeAI) {
      safeMessage = PIIMasker.mask(userMessage).maskedText;
    }

    const fallback = (reason) => {
      const ruled = RuleBasedAssistant.answer({ message: userMessage, schema, healthScore, findings, intent: { intent: 'overview', tables: mentioned } });
      const content = `${ruled.content}\n\n---\n*Open-ended questions need the local AI model, which is unavailable because ${reason}. Simple questions (describe a ${isMongo ? 'collection' : 'table'}, findings, health score, counts) still work instantly.*`;
      if (onToken) onToken(content);
      return { content, provider: 'DB Vision Rule Engine', contextUsed: ruled.contextUsed || [], unavailable: true };
    };

    let health;
    try {
      health = await OllamaClient.checkHealth(settings.ollamaBaseUrl);
    } catch (err) {
      health = { available: false, error: err.message };
    }
    if (!health.available) {
      return fallback(`local Ollama is not reachable at ${settings.ollamaBaseUrl} (start it with \`ollama serve\`)`);
    }
    // "llama3" must match "llama3:latest", but "llama3" must not match "llama3.2:3b"
    const want = String(settings.ollamaModel || '');
    const wantBase = want.includes(':') ? want : `${want}:latest`;
    const hasModel = (health.models || []).some(m => m === want || m === wantBase);
    if (!hasModel) {
      return fallback(`model \`${want}\` is not installed (run \`ollama pull ${want}\`)`);
    }

    // Tables the question is about (named explicitly or matched by column / word overlap)
    const focus = rankTables(userMessage, schema, 6);
    const schemaSummary = AIService.buildSchemaSummary(schema, focus, isMongo);
    const context = AIService.buildFindingsContext(healthScore, findings);
    const queryWanted = wantsQuery(userMessage);
    const dialect = { sqlite: 'SQLite', mysql: 'MySQL', postgres: 'PostgreSQL' }[schema?.databaseType] || String(schema?.databaseType || 'SQL');
    const unit = isMongo ? 'collections' : 'tables';

    const common = `GROUNDING RULES (very important):
- Use ONLY the ${unit} and ${isMongo ? 'fields' : 'columns'} listed in the schema below. Never invent names. If something the user asks about is not in the schema, say so plainly and suggest the closest existing name.
- Do not claim row counts, values or facts that are not given. You cannot see the data itself - for data questions give a query instead of guessing results.
- If the question is not about this database, answer in one sentence that you only help with this database.
- Answer in the same language as the question. Be direct: lead with the answer, at most 8 sentences unless a list is clearly better.`;

    const systemPrompt = isMongo
      ? `You are DB Vision Copilot, a senior MongoDB expert reviewing the connected database "${schema?.databaseName}".

${common}
- Never write SQL.
- Include a query ONLY if the user asks to retrieve, count, filter or aggregate data. Then give exactly one read-only JSON object in a \`\`\`json block: {"collection": "<name>", "filter": {}, "sort": {}, "limit": 20} or {"collection": "<name>", "pipeline": [...]}. Never use $out or $merge.
- For performance advice, name the index and mention its write-cost trade-off.

SCHEMA:
${schemaSummary}
${context ? `\nREVIEW STATUS:\n${context}` : ''}`
      : `You are DB Vision Copilot, a senior ${dialect} database administrator reviewing the connected database "${schema?.databaseName}".

${common}
- The database engine is ${dialect}: write ${dialect}-compatible SQL only${schema?.databaseType === 'mysql' ? ' (quote identifiers with backticks)' : ' (quote identifiers with double quotes only when needed)'}.
- Include SQL ONLY if the user asks to retrieve, count, filter, aggregate or asks for a query. Then give exactly one read-only SELECT inside a \`\`\`sql block, using real table/column names and an explicit LIMIT for row listings.
- When you recommend an index, mention the read benefit and the write overhead. Use only existing columns.

SCHEMA:
${schemaSummary}
${context ? `\nREVIEW STATUS:\n${context}` : ''}`;

    // Real conversation turns (the current question is the last stored message, so drop it)
    const history = chatHistory
      .slice(0, -1)
      .slice(-6)
      .filter(h => h.content)
      .map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: String(h.content).slice(0, 700) }));
    const messages = [{ role: 'system', content: systemPrompt }, ...history, { role: 'user', content: safeMessage }];

    try {
      const result = await OllamaClient.chat(messages, { baseUrl: settings.ollamaBaseUrl, model: settings.ollamaModel, signal, temperature: queryWanted ? 0.05 : 0.15 }, onToken);

      let content = result.response.trim() || 'The model returned an empty answer. Please rephrase your question.';
      if (result.truncated) {
        const note = '\n\n*(The answer reached the length limit - ask me to continue.)*';
        content += note;
        if (onToken) onToken(note);
      }
      const out = {
        content,
        provider: `Ollama (${result.model})`,
        contextUsed: focus.length ? focus.map(t => t.name) : (schema ? schema.tables.map(t => t.name) : [])
      };

      // Only offer a runnable query when the user actually asked for data / a query
      if (queryWanted) {
        if (isMongo) {
          const jsonMatch = result.response.match(/```json\s*([\s\S]*?)```/i) || result.response.match(/```\s*(\{[\s\S]*?\})\s*```/);
          if (jsonMatch) {
            try {
              const parsed = JSON.parse(jsonMatch[1].trim());
              const known = (schema?.tables || []).some(t => t.name === parsed.collection);
              const writes = Array.isArray(parsed.pipeline) && parsed.pipeline.some(st => st && (st.$out || st.$merge));
              if (parsed.collection && known && !writes) {
                out.sqlGenerated = { query: JSON.stringify(parsed, null, 2), explanation: 'Read-only MongoDB query (JSON) suggested by the local model. Review before running.' };
              }
            } catch {
              // invalid JSON from the model: keep the text answer only
            }
          }
        } else {
          const sqlMatch = result.response.match(/```(?:sql)?\s*([\s\S]*?)```/i);
          const sql = sqlMatch?.[1]?.trim();
          if (sql && /^\s*(select|with)\b/i.test(sql) && validateReadOnlySQL(sql).isSafe) {
            const known = new Set((schema?.tables || []).map(t => t.name.toLowerCase()));
            const unknown = AIService.sqlTables(sql).filter(n => !known.has(n.toLowerCase()));
            if (unknown.length === 0) {
              out.sqlGenerated = { query: sql, explanation: 'Read-only query suggested by the local model. Review before running.' };
            } else {
              // A query on a table that does not exist can only fail: do not offer it for execution
              out.content += `\n\n> ⚠️ The suggested query uses ${unknown.length > 1 ? 'tables' : 'a table'} that ${unknown.length > 1 ? 'do' : 'does'} not exist in this database (${unknown.map(n => `\`${n}\``).join(', ')}), so it was not offered for execution.`;
            }
          }
        }
      }
      return out;
    } catch (err) {
      return fallback(`the Ollama request failed (${err.message})`);
    }
  }
}
