import {
  AUTO_ROUTE_THRESHOLD,
  AUTO_ROUTE_MARGIN,
  detectProviderFromConversationUrl,
  tokenizeForRouting,
} from "./types.mjs";
import {
  listSessions,
  getSession,
  getLatestSession,
  findSessionByTopic,
} from "./store.mjs";

function makeSessionPreconditionError(code, message, details = {}) {
  const err = new Error(message);
  err.name = "PreconditionError";
  err.code = code;
  err.category = "PRECONDITION_ERROR";
  err.exitCode = 2;
  err.details = details;
  return err;
}

/**
 * Deterministic CJK bigram + Latin word similarity score in [0, 1] between a prompt
 * and a stored session's topic + title + summary + keywords.
 */
export function computeSessionSimilarity(promptText, session) {
  const queryTokens = new Set(tokenizeForRouting(promptText, 48));
  if (queryTokens.size === 0 || !session) return 0;

  const sessionBag = [
    session.topic || "",
    session.title || "",
    session.summary || "",
    ...(Array.isArray(session.keywords) ? session.keywords : []),
  ].join(" ");
  const sessionTokens = new Set(tokenizeForRouting(sessionBag, 96));
  if (sessionTokens.size === 0) return 0;

  let hits = 0;
  for (const tok of queryTokens) {
    if (sessionTokens.has(tok)) hits += 1;
  }

  // Exact topic mention bonus
  const topicClean = String(session.topic || "").trim().toLowerCase();
  const promptLower = String(promptText || "").toLowerCase();
  let topicBonus = 0;
  if (topicClean.length >= 2 && promptLower.includes(topicClean)) {
    topicBonus = 0.25;
  }

  if (hits === 0 && topicBonus === 0) return 0;

  const unionSize = queryTokens.size + sessionTokens.size - hits;
  const queryCoverage = hits / Math.max(1, Math.min(queryTokens.size, sessionTokens.size));
  const jaccard = hits / Math.max(1, unionSize);

  return Math.min(1, Number((0.75 * queryCoverage + 0.25 * jaccard + topicBonus).toFixed(4)));
}

/**
 * Resolve target session according to strict 4-tier routing precedence:
 * 1) Explicit `session` (by session_id / conversation_id / job_id / direct provider URL)
 * 2) `continueLast` (most recent session for `provider`)
 * 3) Explicit `topic` (exact `(provider, topic)` match -> resume; else new with `pendingTopic`)
 * 4) `route === "auto"` (deterministic CJK bigram + Latin overlap >= 0.35 & margin >= 0.08)
 * 5) Default `route === "new"` -> new session
 */
export function resolveTargetSession(
  stateDir,
  {
    provider,
    prompt = "",
    session = null,
    continueLast = false,
    topic = null,
    route = "new",
  } = {}
) {
  const normProvider = String(provider || "").trim().toLowerCase();
  const normRoute = String(route || "new").trim().toLowerCase();
  if (normRoute !== "new" && normRoute !== "auto") {
    throw makeSessionPreconditionError(
      "INVALID_ROUTE_MODE",
      `Invalid --route "${route}". Expected "new" or "auto".`,
      { route }
    );
  }

  const trimmedTopic = typeof topic === "string" && topic.trim() ? topic.trim() : null;

  // 1. Explicit session reference or direct conversation URL
  if (session && String(session).trim()) {
    const ref = String(session).trim();
    const stored = getSession(stateDir, ref);
    if (stored) {
      if (stored.provider !== normProvider) {
        throw makeSessionPreconditionError(
          "SESSION_PROVIDER_MISMATCH",
          `Session "${ref}" belongs to provider "${stored.provider}", not "${normProvider}".`,
          { session_id: stored.session_id, session_provider: stored.provider, requested_provider: normProvider }
        );
      }
      return {
        action: "resume",
        session: stored,
        pendingTopic: trimmedTopic || stored.topic || null,
        score: 1,
        reason: "explicit_session",
      };
    }

    const urlMatch = detectProviderFromConversationUrl(ref);
    if (urlMatch) {
      if (urlMatch.provider !== normProvider) {
        throw makeSessionPreconditionError(
          "SESSION_PROVIDER_MISMATCH",
          `Conversation URL belongs to provider "${urlMatch.provider}", not "${normProvider}".`,
          { url: ref, url_provider: urlMatch.provider, requested_provider: normProvider }
        );
      }
      return {
        action: "resume",
        session: {
          session_id: null,
          provider: normProvider,
          conversation_id: urlMatch.conversationId,
          conversation_url: urlMatch.url,
          topic: trimmedTopic,
          title: null,
          summary: null,
          keywords: [],
          turn_count: 0,
        },
        pendingTopic: trimmedTopic,
        score: 1,
        reason: "explicit_url",
      };
    }

    throw makeSessionPreconditionError(
      "SESSION_NOT_FOUND",
      `Session not found in local registry and not a recognized ${normProvider} conversation URL: ${ref}`,
      { ref, provider: normProvider }
    );
  }

  // 2. continueLast -> latest session for this provider
  if (continueLast) {
    const latest = getLatestSession(stateDir, normProvider);
    if (latest) {
      return {
        action: "resume",
        session: latest,
        pendingTopic: trimmedTopic || latest.topic || null,
        score: 1,
        reason: "continue_last",
      };
    }
    return {
      action: "new",
      session: null,
      pendingTopic: trimmedTopic,
      score: 0,
      reason: "continue_last_empty",
    };
  }

  // 3. Explicit topic -> exact (provider, topic) match
  if (trimmedTopic) {
    const matched = findSessionByTopic(stateDir, normProvider, trimmedTopic);
    if (matched) {
      return {
        action: "resume",
        session: matched,
        pendingTopic: trimmedTopic,
        score: 1,
        reason: "topic_match",
      };
    }
    return {
      action: "new",
      session: null,
      pendingTopic: trimmedTopic,
      score: 0,
      reason: "new_topic",
    };
  }

  // 4. Deterministic summary auto-routing (route === "auto")
  if (normRoute === "auto") {
    const candidates = listSessions(stateDir, { provider: normProvider, limit: 100 });
    if (candidates.length === 0) {
      return {
        action: "new",
        session: null,
        pendingTopic: null,
        score: 0,
        reason: "auto_route_no_sessions",
      };
    }

    const scored = candidates
      .map((s) => ({
        session: s,
        score: computeSessionSimilarity(prompt, s),
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return Date.parse(b.session.updated_at || 0) - Date.parse(a.session.updated_at || 0);
      });

    const best = scored[0];
    const second = scored[1] || null;
    const margin = second ? best.score - second.score : best.score;

    if (best.score >= AUTO_ROUTE_THRESHOLD && (!second || margin >= AUTO_ROUTE_MARGIN)) {
      return {
        action: "resume",
        session: best.session,
        pendingTopic: best.session.topic || null,
        score: Number(best.score.toFixed(3)),
        margin: Number(margin.toFixed(3)),
        reason: "auto_route",
      };
    }

    return {
      action: "new",
      session: null,
      pendingTopic: null,
      score: Number(best.score.toFixed(3)),
      margin: Number(margin.toFixed(3)),
      reason: "auto_route_below_threshold",
    };
  }

  // 5. Default: brand-new conversation
  return {
    action: "new",
    session: null,
    pendingTopic: null,
    score: 0,
    reason: "new_session",
  };
}
