// providers/prompt-cache.js — opt-in Anthropic prompt-caching breakpoints.
//
// Anthropic caches only up to blocks that carry `cache_control`. Clients that
// reach us through a format converter send none, so every turn re-bills the whole
// prefix as input. applyPromptCache adds at most three breakpoints, in prompt order:
//   (a) the last tool definition   — caches all tools
//   (b) the last system block      — caches tools + system
//   (c) the last markable block of the last message — the moving tail: each turn
//       reads the previous turn's prefix and writes only the new blocks.
// A fourth, mid-conversation breakpoint is not added: the API looks back ~20
// blocks from a breakpoint and an agent turn adds 1-3, so the tail mark already
// hits the previous turn's entry.
//
// Client-managed: if ANY cache_control is already present (client or an earlier
// pass of ours), nothing is added. That keeps the total within the API limit of 4,
// never mixes TTLs, and makes a second application a no-op.
//
// Pure: returns `parsed` itself when nothing changes, else a copy-on-write object
// (only the touched arrays/blocks are copied; marks are appended to blocks, never
// reordering anything).

const UNMARKABLE_TYPES = new Set(['thinking', 'redacted_thinking']);

/** Parse a config value into a TTL, or null (disabled). */
export function parsePromptCacheTtl(value) {
  return value === '5m' || value === '1h' ? value : null;
}

function markFor(ttl) {
  return ttl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
}

function blockHasMark(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.cache_control != null) return true;
  // tool_result may nest its own content blocks
  return Array.isArray(block.content) && block.content.some(blockHasMark);
}

function hasAnyMark(parsed) {
  if (parsed.cache_control != null) return true;
  if (Array.isArray(parsed.tools) && parsed.tools.some(blockHasMark)) return true;
  if (Array.isArray(parsed.system) && parsed.system.some(blockHasMark)) return true;
  return Array.isArray(parsed.messages) &&
    parsed.messages.some(m => m && Array.isArray(m.content) && m.content.some(blockHasMark));
}

function isMarkable(block) {
  if (!block || typeof block !== 'object' || typeof block.type !== 'string') return false;
  if (UNMARKABLE_TYPES.has(block.type)) return false;
  if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
  return true;
}

/** Copy `blocks` with the last markable one (scanning backward) marked; null if none. */
function markLastMarkable(blocks, mark) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (isMarkable(blocks[i])) {
      const out = blocks.slice();
      out[i] = { ...blocks[i], cache_control: mark };
      return out;
    }
  }
  return null;
}

/** String content → one text block (same text); arrays as-is; anything else → null. */
function asBlocks(content) {
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : null;
  return Array.isArray(content) ? content : null;
}

/**
 * Add prompt-cache breakpoints to a parsed Messages-API body.
 * @param {object} parsed  JSON.parse output of a /v1/messages body
 * @param {'5m'|'1h'|null} ttl  null → disabled (returns `parsed`)
 * @returns {object} `parsed` when unchanged, else a new body
 */
export function applyPromptCache(parsed, ttl) {
  if (!ttl || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
  if (hasAnyMark(parsed)) return parsed;
  const mark = markFor(ttl);
  let out = parsed;

  if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
    const last = parsed.tools.length - 1;
    const tool = parsed.tools[last];
    if (tool && typeof tool === 'object') {
      const tools = parsed.tools.slice();
      tools[last] = { ...tool, cache_control: mark };
      out = { ...out, tools };
    }
  }

  const system = asBlocks(parsed.system);
  if (system) {
    const marked = markLastMarkable(system, mark);
    if (marked) out = { ...out, system: marked };
  }

  if (Array.isArray(parsed.messages) && parsed.messages.length > 0) {
    const last = parsed.messages.length - 1;
    const msg = parsed.messages[last];
    const content = msg && typeof msg === 'object' ? asBlocks(msg.content) : null;
    const marked = content ? markLastMarkable(content, mark) : null;
    if (marked) {
      const messages = parsed.messages.slice();
      messages[last] = { ...msg, content: marked };
      out = { ...out, messages };
    }
  }
  return out;
}
