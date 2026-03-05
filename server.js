const express = require('express');
const axios = require('axios');
const cors = require('cors');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const PORT = toInt(process.env.PORT, 3001);
const OLLAMA_BASE_URL = (process.env.OLLAMA_BASE_URL || 'http://localhost:11434').replace(/\/+$/, '');
const OLLAMA_CHAT_URL = `${OLLAMA_BASE_URL}/api/chat`;
const OLLAMA_GENERATE_URL = `${OLLAMA_BASE_URL}/api/generate`;
const OLLAMA_TAGS_URL = `${OLLAMA_BASE_URL}/api/tags`;
const DEFAULT_MODEL = cleanString(process.env.MODEL_NAME, 'mistral');
const REQUEST_TIMEOUT_MS = toInt(process.env.REQUEST_TIMEOUT_MS, 120000);
const MAX_MESSAGE_CHARS = toInt(process.env.MAX_MESSAGE_CHARS, 4000);
const MAX_HISTORY_MESSAGES = toInt(process.env.MAX_HISTORY_MESSAGES, 24);
const MAX_CONTEXT_ITEMS = toInt(process.env.MAX_CONTEXT_ITEMS, 8);
const MAX_SESSION_MESSAGES = toInt(process.env.MAX_SESSION_MESSAGES, 80);
const SESSION_TTL_MS = toInt(process.env.SESSION_TTL_MS, 12 * 60 * 60 * 1000);
const MAX_SESSIONS = toInt(process.env.MAX_SESSIONS, 1000);
const CACHE_TTL_MS = toInt(process.env.CACHE_TTL_MS, 60 * 1000);
const MAX_CACHE_ITEMS = toInt(process.env.MAX_CACHE_ITEMS, 500);
const RATE_LIMIT_WINDOW_MS = toInt(process.env.RATE_LIMIT_WINDOW_MS, 60 * 1000);
const RATE_LIMIT_MAX_REQUESTS = toInt(process.env.RATE_LIMIT_MAX_REQUESTS, 80);

const STYLE_INSTRUCTIONS = {
  concise: 'Keep the response short and direct. Prefer bullets over long paragraphs.',
  balanced: 'Provide a concise answer first, then brief supporting detail when useful.',
  detailed: 'Provide a structured and thorough answer with clear steps and tradeoffs.'
};

const BASE_SYSTEM_PROMPT = `
You are a general-purpose AI assistant.

Core behavior:
- Be helpful, accurate, and concise.
- Answer directly first. Add detail only when useful.
- Ask clarifying questions only when needed.
- If uncertain, clearly state uncertainty and avoid fabrication.
- Keep a neutral, professional tone.

Safety and quality:
- Refuse or safely redirect harmful, illegal, or abusive requests.
- Protect privacy and avoid exposing sensitive data.
- Prefer practical, actionable answers over generic filler.
`.trim();

const stats = {
  startTime: Date.now(),
  totalRequests: 0,
  askRequests: 0,
  chatRequests: 0,
  streamRequests: 0,
  errors: 0,
  cacheHits: 0,
  cacheMisses: 0,
  rateLimited: 0
};

const sessions = new Map();
const responseCache = new Map();
const rateLimitBuckets = new Map();
let infoData = loadInfoData();

const maintenanceTimer = setInterval(() => {
  pruneSessions();
  pruneResponseCache();
  pruneRateLimitBuckets();
}, 60 * 1000);

if (typeof maintenanceTimer.unref === 'function') {
  maintenanceTimer.unref();
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function cleanString(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeStyle(style) {
  if (typeof style !== 'string') {
    return 'balanced';
  }
  const normalized = style.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STYLE_INSTRUCTIONS, normalized) ? normalized : 'balanced';
}

function normalizeModel(model) {
  const cleaned = cleanString(model, '');
  return cleaned || DEFAULT_MODEL;
}

function normalizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') {
    return '';
  }

  const trimmed = sessionId.trim();
  if (!trimmed || trimmed.length > 120) {
    return '';
  }

  return /^[a-zA-Z0-9._:-]+$/.test(trimmed) ? trimmed : '';
}

function createSessionId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

function loadInfoData() {
  try {
    if (!fs.existsSync('info.json')) {
      return [];
    }

    const parsed = JSON.parse(fs.readFileSync('info.json', 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.warn('Failed to load info.json, continuing without local context.');
    return [];
  }
}

function tokenize(text) {
  if (typeof text !== 'string') {
    return [];
  }
  return (text.toLowerCase().match(/[a-z0-9_./:-]+/g) || []).filter(Boolean);
}

function scoreContextItem(queryText, queryTokens, item) {
  if (!item || typeof item !== 'object') {
    return 0;
  }

  const topic = typeof item.topic === 'string' ? item.topic.toLowerCase() : '';
  const description = typeof item.description === 'string' ? item.description.toLowerCase() : '';
  const keywords = Array.isArray(item.keywords)
    ? item.keywords.filter((keyword) => typeof keyword === 'string').map((keyword) => keyword.toLowerCase())
    : [];

  let score = 0;
  if (topic && queryText.includes(topic)) {
    score += 8;
  }

  for (const keyword of keywords) {
    if (queryText.includes(keyword)) {
      score += 5;
    }
  }

  const referenceTokens = new Set([...tokenize(topic), ...tokenize(description), ...keywords.flatMap((kw) => tokenize(kw))]);
  for (const token of queryTokens) {
    if (referenceTokens.has(token)) {
      score += 1;
    }
  }

  return score;
}

function getRelevantContextItems(userMessage, maxItems = MAX_CONTEXT_ITEMS) {
  if (!infoData.length || typeof userMessage !== 'string') {
    return [];
  }

  const queryText = userMessage.toLowerCase();
  const queryTokens = tokenize(queryText);
  return infoData
    .map((item) => ({ item, score: scoreContextItem(queryText, queryTokens, item) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxItems)
    .map((entry) => entry.item);
}

function buildContextBlock(userMessage, useContext = true) {
  if (!useContext) {
    return { contextBlock: '', contextTopics: [] };
  }

  const relevantItems = getRelevantContextItems(userMessage);
  if (!relevantItems.length) {
    return { contextBlock: '', contextTopics: [] };
  }

  const lines = relevantItems
    .map((item, index) => {
      const topic = typeof item.topic === 'string' ? item.topic : `topic_${index + 1}`;
      const description = typeof item.description === 'string' ? item.description : '';
      return `${index + 1}. ${topic}: ${description}`.trim();
    })
    .join('\n');

  const contextTopics = relevantItems
    .map((item) => (typeof item.topic === 'string' ? item.topic : null))
    .filter(Boolean);

  return {
    contextBlock: `Local context (use if relevant, do not overfit to it):\n${lines}`,
    contextTopics
  };
}

function buildSystemPrompt(style = 'balanced') {
  return `${BASE_SYSTEM_PROMPT}\n\nResponse style:\n- ${STYLE_INSTRUCTIONS[style] || STYLE_INSTRUCTIONS.balanced}`;
}

function sanitizeHistoryMessages(messages) {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .filter((message) => message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')
    .map((message) => ({
      role: message.role,
      content: message.content,
      at: typeof message.at === 'number' ? message.at : Date.now()
    }));
}

function getOrCreateSession(requestedSessionId) {
  pruneSessions();
  const normalizedId = normalizeSessionId(requestedSessionId);
  const id = normalizedId || createSessionId();

  let session = sessions.get(id);
  if (!session) {
    session = {
      id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: []
    };
    sessions.set(id, session);
  }

  session.updatedAt = Date.now();
  session.messages = sanitizeHistoryMessages(session.messages).slice(-MAX_SESSION_MESSAGES);
  return session;
}

function pruneSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (!session || typeof session.updatedAt !== 'number' || session.updatedAt < cutoff) {
      sessions.delete(id);
    }
  }

  while (sessions.size > MAX_SESSIONS) {
    let oldestKey = null;
    let oldestTimestamp = Infinity;
    for (const [id, session] of sessions) {
      const ts = typeof session.updatedAt === 'number' ? session.updatedAt : 0;
      if (ts < oldestTimestamp) {
        oldestTimestamp = ts;
        oldestKey = id;
      }
    }

    if (!oldestKey) {
      break;
    }
    sessions.delete(oldestKey);
  }
}

function appendToSession(session, role, content) {
  session.messages.push({ role, content, at: Date.now() });
  if (session.messages.length > MAX_SESSION_MESSAGES) {
    session.messages = session.messages.slice(-MAX_SESSION_MESSAGES);
  }
  session.updatedAt = Date.now();
}

function takeLastMessages(messages, count) {
  if (!Array.isArray(messages) || count <= 0) {
    return [];
  }
  return messages.slice(-count);
}

function buildMessages({ userMessage, style, contextBlock, historyMessages }) {
  const messages = [{ role: 'system', content: buildSystemPrompt(style) }];

  if (contextBlock) {
    messages.push({ role: 'system', content: contextBlock });
  }

  for (const historyMessage of historyMessages) {
    messages.push({
      role: historyMessage.role,
      content: historyMessage.content
    });
  }

  messages.push({ role: 'user', content: userMessage });
  return messages;
}

function messagesToPrompt(messages) {
  const lines = messages.map((message) => {
    if (message.role === 'system') {
      return `System: ${message.content}`;
    }
    if (message.role === 'assistant') {
      return `Assistant: ${message.content}`;
    }
    return `User: ${message.content}`;
  });

  return `${lines.join('\n\n')}\n\nAssistant:`;
}

function extractOptionInput(body) {
  const options = body && typeof body.options === 'object' && body.options !== null ? { ...body.options } : {};
  if (body && Object.prototype.hasOwnProperty.call(body, 'temperature')) {
    options.temperature = body.temperature;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'top_p')) {
    options.top_p = body.top_p;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'topP')) {
    options.top_p = body.topP;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'num_predict')) {
    options.num_predict = body.num_predict;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'numPredict')) {
    options.num_predict = body.numPredict;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'repeat_penalty')) {
    options.repeat_penalty = body.repeat_penalty;
  }
  if (body && Object.prototype.hasOwnProperty.call(body, 'repeatPenalty')) {
    options.repeat_penalty = body.repeatPenalty;
  }
  return options;
}

function normalizeGenerationOptions(rawOptions) {
  const options = {};
  const temperature = toNumber(rawOptions.temperature);
  const topP = toNumber(rawOptions.top_p);
  const numPredict = toNumber(rawOptions.num_predict);
  const repeatPenalty = toNumber(rawOptions.repeat_penalty);

  if (temperature !== null) {
    options.temperature = clamp(temperature, 0, 2);
  }
  if (topP !== null) {
    options.top_p = clamp(topP, 0, 1);
  }
  if (numPredict !== null) {
    options.num_predict = Math.round(clamp(numPredict, 1, 4096));
  }
  if (repeatPenalty !== null) {
    options.repeat_penalty = clamp(repeatPenalty, 0.8, 2);
  }
  return options;
}

function createCacheKey(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function getCachedResponse(cacheKey) {
  const entry = responseCache.get(cacheKey);
  if (!entry) {
    return null;
  }

  if (entry.expiresAt <= Date.now()) {
    responseCache.delete(cacheKey);
    return null;
  }

  return entry.value;
}

function setCachedResponse(cacheKey, value) {
  pruneResponseCache();
  responseCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  while (responseCache.size > MAX_CACHE_ITEMS) {
    const oldestKey = responseCache.keys().next().value;
    if (!oldestKey) {
      break;
    }
    responseCache.delete(oldestKey);
  }
}

function pruneResponseCache() {
  const now = Date.now();
  for (const [key, entry] of responseCache) {
    if (!entry || entry.expiresAt <= now) {
      responseCache.delete(key);
    }
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function pruneRateLimitBuckets() {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
  for (const [ip, bucket] of rateLimitBuckets) {
    if (!bucket || bucket.windowStart < cutoff) {
      rateLimitBuckets.delete(ip);
    }
  }
}

function enforceRateLimit(req, res) {
  const ip = getClientIp(req);
  const now = Date.now();
  const existing = rateLimitBuckets.get(ip);

  let bucket = existing;
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    bucket = { count: 0, windowStart: now };
  }

  bucket.count += 1;
  rateLimitBuckets.set(ip, bucket);

  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    stats.rateLimited += 1;
    const retryAfterSeconds = Math.ceil((bucket.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000);
    res.setHeader('Retry-After', String(Math.max(retryAfterSeconds, 1)));
    res.status(429).json({
      error: 'Rate limit exceeded',
      retryAfterSeconds: Math.max(retryAfterSeconds, 1)
    });
    return false;
  }

  return true;
}

function extractUsage(data) {
  const toMs = (nanoseconds) => (typeof nanoseconds === 'number' ? Math.round(nanoseconds / 1e6) : null);
  return {
    promptTokens: typeof data?.prompt_eval_count === 'number' ? data.prompt_eval_count : null,
    completionTokens: typeof data?.eval_count === 'number' ? data.eval_count : null,
    totalDurationMs: toMs(data?.total_duration),
    loadDurationMs: toMs(data?.load_duration),
    evalDurationMs: toMs(data?.eval_duration)
  };
}

function getErrorSummary(error) {
  const backendStatus = error?.response?.status;
  const backendData = error?.response?.data;
  return {
    status: backendStatus || null,
    message: error?.message || 'Unknown error',
    backendData
  };
}

async function queryOllamaChat(model, messages, options) {
  const response = await axios.post(
    OLLAMA_CHAT_URL,
    {
      model,
      messages,
      options,
      stream: false
    },
    { timeout: REQUEST_TIMEOUT_MS }
  );

  const answer = response?.data?.message?.content;
  if (typeof answer !== 'string') {
    throw new Error('Invalid response from Ollama chat endpoint');
  }

  return {
    answer: answer.trim(),
    usage: extractUsage(response.data),
    backend: 'chat'
  };
}

async function queryOllamaGenerate(model, messages, options) {
  const prompt = messagesToPrompt(messages);
  const response = await axios.post(
    OLLAMA_GENERATE_URL,
    {
      model,
      prompt,
      options,
      stream: false
    },
    { timeout: REQUEST_TIMEOUT_MS }
  );

  const answer = response?.data?.response;
  if (typeof answer !== 'string') {
    throw new Error('Invalid response from Ollama generate endpoint');
  }

  return {
    answer: answer.trim(),
    usage: extractUsage(response.data),
    backend: 'generate'
  };
}

async function generateAssistantReply(model, messages, options) {
  let chatError = null;
  try {
    return await queryOllamaChat(model, messages, options);
  } catch (error) {
    chatError = error;
  }

  try {
    return await queryOllamaGenerate(model, messages, options);
  } catch (generateError) {
    if (chatError) {
      const chatSummary = getErrorSummary(chatError);
      const generateSummary = getErrorSummary(generateError);
      const combinedError = new Error(
        `Both chat and generate backends failed. chat=${chatSummary.message}, generate=${generateSummary.message}`
      );
      combinedError.chatSummary = chatSummary;
      combinedError.generateSummary = generateSummary;
      throw combinedError;
    }
    throw generateError;
  }
}

async function runAssistantTurn({
  userMessage,
  style,
  model,
  options,
  useContext,
  useCache,
  historyMessages,
  session
}) {
  const context = buildContextBlock(userMessage, useContext);
  const history = session ? takeLastMessages(session.messages, historyMessages) : [];
  const messages = buildMessages({
    userMessage,
    style,
    contextBlock: context.contextBlock,
    historyMessages: history
  });

  const cacheKey = createCacheKey({
    model,
    options,
    messages
  });

  let cached = false;
  let result = null;

  if (useCache) {
    const cachedValue = getCachedResponse(cacheKey);
    if (cachedValue) {
      stats.cacheHits += 1;
      cached = true;
      result = cachedValue;
    } else {
      stats.cacheMisses += 1;
    }
  }

  if (!result) {
    result = await generateAssistantReply(model, messages, options);
    if (useCache) {
      setCachedResponse(cacheKey, result);
    }
  }

  if (session) {
    appendToSession(session, 'user', userMessage);
    appendToSession(session, 'assistant', result.answer);
  }

  return {
    ...result,
    cached,
    contextTopics: context.contextTopics
  };
}

function validateUserMessage(inputValue, fieldName = 'message') {
  const value = typeof inputValue === 'string' ? inputValue.trim() : '';
  if (!value) {
    return { ok: false, error: `${fieldName} must be a non-empty string` };
  }
  if (value.length > MAX_MESSAGE_CHARS) {
    return { ok: false, error: `${fieldName} is too long (max ${MAX_MESSAGE_CHARS} characters)` };
  }
  return { ok: true, value };
}

function sendServerError(res, message, error) {
  stats.errors += 1;
  const summary = getErrorSummary(error);
  console.error(message, summary);
  res.status(500).json({ error: message });
}

app.post('/ask', async (req, res) => {
  stats.totalRequests += 1;
  stats.askRequests += 1;

  if (!enforceRateLimit(req, res)) {
    return;
  }

  const validation = validateUserMessage(req.body?.question, 'question');
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  const model = normalizeModel(req.body?.model);
  const style = normalizeStyle(req.body?.style);
  const useContext = req.body?.useContext !== false;
  const useCache = req.body?.useCache !== false;
  const optionInput = extractOptionInput(req.body || {});
  const options = normalizeGenerationOptions(optionInput);

  try {
    const result = await runAssistantTurn({
      userMessage: validation.value,
      style,
      model,
      options,
      useContext,
      useCache,
      historyMessages: 0,
      session: null
    });

    return res.json({ answer: result.answer });
  } catch (error) {
    return sendServerError(res, 'Failed to get a response from the AI backend', error);
  }
});

app.post('/chat', async (req, res) => {
  stats.totalRequests += 1;
  stats.chatRequests += 1;

  if (!enforceRateLimit(req, res)) {
    return;
  }

  const validation = validateUserMessage(req.body?.message, 'message');
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  const style = normalizeStyle(req.body?.style);
  const model = normalizeModel(req.body?.model);
  const useContext = req.body?.useContext !== false;
  const useCache = req.body?.useCache !== false;
  const reset = req.body?.reset === true;
  const includeDebug = req.body?.includeDebug === true;
  const historyMessages = clamp(
    toInt(req.body?.historyMessages, MAX_HISTORY_MESSAGES),
    0,
    MAX_HISTORY_MESSAGES
  );
  const optionInput = extractOptionInput(req.body || {});
  const options = normalizeGenerationOptions(optionInput);

  const session = getOrCreateSession(req.body?.sessionId);
  if (reset) {
    session.messages = [];
  }

  try {
    const result = await runAssistantTurn({
      userMessage: validation.value,
      style,
      model,
      options,
      useContext,
      useCache,
      historyMessages,
      session
    });

    const payload = {
      sessionId: session.id,
      answer: result.answer,
      model,
      backend: result.backend,
      cached: result.cached,
      contextTopics: result.contextTopics,
      usage: result.usage
    };

    if (includeDebug) {
      payload.debug = {
        historyMessagesUsed: historyMessages,
        sessionMessageCount: session.messages.length,
        options
      };
    }

    return res.json(payload);
  } catch (error) {
    return sendServerError(res, 'Failed to get a response from the AI backend', error);
  }
});

app.post('/chat/stream', async (req, res) => {
  stats.totalRequests += 1;
  stats.streamRequests += 1;

  if (!enforceRateLimit(req, res)) {
    return;
  }

  const validation = validateUserMessage(req.body?.message, 'message');
  if (!validation.ok) {
    return res.status(400).json({ error: validation.error });
  }

  const style = normalizeStyle(req.body?.style);
  const model = normalizeModel(req.body?.model);
  const useContext = req.body?.useContext !== false;
  const useCache = req.body?.useCache !== false;
  const reset = req.body?.reset === true;
  const historyMessages = clamp(
    toInt(req.body?.historyMessages, MAX_HISTORY_MESSAGES),
    0,
    MAX_HISTORY_MESSAGES
  );
  const optionInput = extractOptionInput(req.body || {});
  const options = normalizeGenerationOptions(optionInput);

  const session = getOrCreateSession(req.body?.sessionId);
  if (reset) {
    session.messages = [];
  }

  const context = buildContextBlock(validation.value, useContext);
  const history = takeLastMessages(session.messages, historyMessages);
  const messages = buildMessages({
    userMessage: validation.value,
    style,
    contextBlock: context.contextBlock,
    historyMessages: history
  });
  const cacheKey = createCacheKey({ model, options, messages });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const sendSse = (eventName, payload) => {
    if (eventName) {
      res.write(`event: ${eventName}\n`);
    }
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  try {
    if (useCache) {
      const cached = getCachedResponse(cacheKey);
      if (cached) {
        stats.cacheHits += 1;
        appendToSession(session, 'user', validation.value);
        appendToSession(session, 'assistant', cached.answer);
        sendSse('token', { token: cached.answer });
        sendSse('done', {
          sessionId: session.id,
          answer: cached.answer,
          model,
          backend: cached.backend,
          cached: true,
          contextTopics: context.contextTopics,
          usage: cached.usage
        });
        res.end();
        return;
      }
      stats.cacheMisses += 1;
    }

    const prompt = messagesToPrompt(messages);
    const upstream = await axios.post(
      OLLAMA_GENERATE_URL,
      {
        model,
        prompt,
        options,
        stream: true
      },
      {
        timeout: REQUEST_TIMEOUT_MS,
        responseType: 'stream'
      }
    );

    let buffer = '';
    let fullAnswer = '';
    let donePayload = null;
    let completed = false;

    const finish = () => {
      if (completed) {
        return;
      }
      completed = true;

      appendToSession(session, 'user', validation.value);
      appendToSession(session, 'assistant', fullAnswer.trim());

      const finalResult = {
        answer: fullAnswer.trim(),
        usage: extractUsage(donePayload || {}),
        backend: 'generate-stream'
      };
      if (useCache) {
        setCachedResponse(cacheKey, finalResult);
      }

      sendSse('done', {
        sessionId: session.id,
        answer: finalResult.answer,
        model,
        backend: finalResult.backend,
        cached: false,
        contextTopics: context.contextTopics,
        usage: finalResult.usage
      });
      res.end();
    };

    upstream.data.on('data', (chunk) => {
      buffer += chunk.toString('utf-8');
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }

        let parsed = null;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }

        if (typeof parsed.response === 'string' && parsed.response) {
          fullAnswer += parsed.response;
          sendSse('token', { token: parsed.response });
        }

        if (parsed.done === true) {
          donePayload = parsed;
          finish();
          return;
        }
      }
    });

    upstream.data.on('end', () => {
      finish();
    });

    upstream.data.on('error', (error) => {
      if (!completed) {
        sendSse('error', { error: 'Streaming backend connection failed' });
        res.end();
      }
      console.error('Stream error:', getErrorSummary(error));
    });

    req.on('close', () => {
      if (!completed && upstream?.data?.destroy) {
        upstream.data.destroy();
      }
    });
  } catch (error) {
    stats.errors += 1;
    sendSse('error', { error: 'Failed to stream from AI backend' });
    res.end();
    console.error('Failed to start stream:', getErrorSummary(error));
  }
});

app.get('/session/:sessionId', (req, res) => {
  const sessionId = normalizeSessionId(req.params.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'Invalid sessionId' });
  }

  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ error: 'Session not found' });
  }

  return res.json({
    sessionId: session.id,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    messages: session.messages
  });
});

app.delete('/session/:sessionId', (req, res) => {
  const sessionId = normalizeSessionId(req.params.sessionId);
  if (!sessionId) {
    return res.status(400).json({ error: 'Invalid sessionId' });
  }

  const deleted = sessions.delete(sessionId);
  return res.json({
    deleted
  });
});

app.get('/sessions', (_req, res) => {
  const list = Array.from(sessions.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 100)
    .map((session) => ({
      sessionId: session.id,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messageCount: session.messages.length
    }));

  return res.json({
    count: list.length,
    sessions: list
  });
});

app.get('/models', async (_req, res) => {
  try {
    const response = await axios.get(OLLAMA_TAGS_URL, { timeout: 10000 });
    const models = Array.isArray(response?.data?.models)
      ? response.data.models.map((model) => ({
          name: model.name,
          size: model.size,
          modified_at: model.modified_at
        }))
      : [];

    return res.json({ models });
  } catch (error) {
    return res.status(502).json({ error: 'Failed to fetch models from Ollama' });
  }
});

app.post('/reload-context', (_req, res) => {
  infoData = loadInfoData();
  return res.json({
    ok: true,
    contextItems: infoData.length
  });
});

app.get('/stats', (_req, res) => {
  return res.json({
    ...stats,
    uptimeSeconds: Math.round((Date.now() - stats.startTime) / 1000),
    activeSessions: sessions.size,
    cacheEntries: responseCache.size
  });
});

app.get('/health', async (_req, res) => {
  try {
    const response = await axios.get(OLLAMA_TAGS_URL, { timeout: 5000 });
    const modelCount = Array.isArray(response?.data?.models) ? response.data.models.length : 0;
    return res.json({
      ok: true,
      defaultModel: DEFAULT_MODEL,
      backendReachable: true,
      modelCount
    });
  } catch {
    return res.status(503).json({
      ok: false,
      defaultModel: DEFAULT_MODEL,
      backendReachable: false
    });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`General-purpose AI server running at http://localhost:${PORT}`);
});
