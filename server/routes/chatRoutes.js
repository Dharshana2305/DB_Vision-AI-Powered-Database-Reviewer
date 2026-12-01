import { Router } from 'express';
import { getOrConnectAdapter } from '../utils/adapters.js';
import { store } from '../db/store.js';
import { authenticate, requireProjectOwner } from '../middleware/auth.js';
import { AIService } from '../ai/AIService.js';

const router = Router();

// Get chat history for specific database or active database
router.get('/projects/:id/chat', authenticate, requireProjectOwner, (req, res) => {
  const projectId = req.params.id;
  const databaseKey = req.query.databaseKey;
  const activeDbKey = store.getDatabaseKey(projectId);
  const targetDbKey = databaseKey || activeDbKey;
  const messages = store.getChatMessages(projectId, targetDbKey);
  const availableDatabases = store.getChatDatabases(projectId);

  res.json({
    success: true,
    messages,
    databaseKey: targetDbKey,
    activeDatabaseKey: activeDbKey,
    availableDatabases
  });
});

// Clear chat history for specific database
router.delete('/projects/:id/chat', authenticate, requireProjectOwner, (req, res) => {
  const projectId = req.params.id;
  const databaseKey = req.query.databaseKey;
  const activeDbKey = store.getDatabaseKey(projectId);
  const targetDbKey = databaseKey || activeDbKey;

  store.clearChatMessages(projectId, targetDbKey);

  res.json({
    success: true,
    message: 'Chat history cleared successfully for this database.',
    databaseKey: targetDbKey
  });
});

// Short-lived cache for live schema extraction (only used when no stored review snapshot exists)
const schemaCache = new Map();

/** Copies review-time profiling (sample values, PII flags) onto a freshly extracted schema. */
function mergeProfile(live, snapshot) {
  if (!snapshot?.tables) return live;
  const snapTables = new Map(snapshot.tables.map(t => [t.name, t]));
  for (const t of live.tables || []) {
    const old = snapTables.get(t.name);
    if (!old) continue;
    const oldCols = new Map((old.columns || []).map(c => [c.name, c]));
    for (const c of t.columns || []) {
      const oc = oldCols.get(c.name);
      if (oc?.sampleValues && !c.sampleValues) c.sampleValues = oc.sampleValues;
      if (oc?.piiFlag && !c.piiFlag) c.piiFlag = oc.piiFlag;
    }
  }
  return live;
}

/**
 * Saves the user message and gathers everything the Copilot needs.
 * The schema is read from the LIVE connected database (cached for a minute) so answers match what
 * is in the database right now; the last review snapshot is only a fallback. There is deliberately
 * no sample-database fallback: answering about a database the user did not connect is worse than
 * saying nothing is connected.
 */
async function prepareChat(req) {
  const projectId = req.params.id;
  const { message } = req.body || {};
  // Chat always talks to the database that is connected now, so history and schema always match
  const targetDbKey = store.getDatabaseKey(projectId);

  store.addChatMessage(projectId, {
    id: `MSG-${Date.now()}-U`,
    role: 'user',
    content: message.trim(),
    timestamp: new Date().toISOString()
  }, targetDbKey);

  const latestReview = store.getReviews(projectId)[0];
  const snapshot = latestReview?.schemaSnapshot;
  let schema = null;

  const cached = schemaCache.get(projectId);
  if (cached && cached.dbKey === targetDbKey && Date.now() - cached.at < 60000) {
    schema = cached.schema;
  } else {
    const adapter = await getOrConnectAdapter(projectId, req.user.id);
    if (adapter) {
      try {
        schema = mergeProfile(await adapter.extractSchema(), snapshot);
        schemaCache.set(projectId, { at: Date.now(), dbKey: targetDbKey, schema });
      } catch (e) {
        console.warn('Schema extraction for chat failed:', e.message);
      }
    }
  }
  if (!schema) schema = snapshot || null;

  return {
    projectId,
    targetDbKey,
    schema,
    healthScore: latestReview?.healthScore,
    findings: latestReview?.findings || [],
    history: store.getChatMessages(projectId, targetDbKey)
  };
}

function storeAssistantMessage(projectId, targetDbKey, result) {
  const assistantMsg = {
    id: `MSG-${Date.now()}-A`,
    role: 'assistant',
    content: result.content,
    provider: result.provider,
    contextUsed: result.contextUsed,
    ...(result.sqlGenerated ? { sqlGenerated: result.sqlGenerated } : {}),
    timestamp: new Date().toISOString()
  };
  store.addChatMessage(projectId, assistantMsg, targetDbKey);
  return assistantMsg;
}

// Send chat message (non-streaming; kept for compatibility)
router.post('/projects/:id/chat', authenticate, requireProjectOwner, async (req, res) => {
  const { message } = req.body || {};
  if (!message || !message.trim()) {
    res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Message content is required.' } });
    return;
  }

  try {
    const ctx = await prepareChat(req);
    const result = await AIService.chat({
      projectId: ctx.projectId,
      userMessage: message.trim(),
      schema: ctx.schema,
      healthScore: ctx.healthScore,
      findings: ctx.findings,
      chatHistory: ctx.history
    });
    const assistantMsg = storeAssistantMessage(ctx.projectId, ctx.targetDbKey, result);
    res.json({ success: true, message: assistantMsg, databaseKey: ctx.targetDbKey, availableDatabases: store.getChatDatabases(ctx.projectId) });
  } catch (err) {
    console.error('Chat error:', err);
    res.status(500).json({ success: false, error: { code: 'AI_CHAT_ERROR', message: err.message || 'Chat service error' } });
  }
});

// Send chat message with a live token stream (Server-Sent Events)
router.post('/projects/:id/chat/stream', authenticate, requireProjectOwner, async (req, res) => {
  const { message } = req.body || {};
  if (!message || !message.trim()) {
    res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: 'Message content is required.' } });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  const send = obj => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); };

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  try {
    const ctx = await prepareChat(req);
    send({ type: 'start' });
    const result = await AIService.chat({
      projectId: ctx.projectId,
      userMessage: message.trim(),
      schema: ctx.schema,
      healthScore: ctx.healthScore,
      findings: ctx.findings,
      chatHistory: ctx.history
    }, text => send({ type: 'token', text }), abort.signal);

    const assistantMsg = storeAssistantMessage(ctx.projectId, ctx.targetDbKey, result);
    send({ type: 'done', message: assistantMsg, databaseKey: ctx.targetDbKey, availableDatabases: store.getChatDatabases(ctx.projectId) });
  } catch (err) {
    console.error('Chat stream error:', err);
    send({ type: 'error', message: err.message || 'Chat service error' });
  } finally {
    res.end();
  }
});

// Explain My Database
router.post('/projects/:id/explain', authenticate, requireProjectOwner, async (req, res) => {
  const projectId = req.params.id;
  const adapter = await getOrConnectAdapter(projectId, req.user.id);

  if (!adapter) {
    res.status(400).json({ success: false, error: { code: 'NO_CONNECTION', message: 'Database is not connected.' } });
    return;
  }

  try {
    const schema = await adapter.extractSchema();
    const result = await AIService.explainDatabase(schema);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: { code: 'EXPLAIN_FAILED', message: err.message || 'Failed to explain database' } });
  }
});

export default router;
