export function isHtmlLike(text) {
  const head = (text || "").slice(0, 512).trimStart().toLowerCase()
  return /^<(?:!doctype|html|head|body|title|meta|div|script|style|a\b)/.test(head)
}

export function parseRobots(text, agent) {
  // Non-string payloads (null/undefined from broken responses) never throw;
  // they parse as an empty policy.
  if (typeof text !== "string") return { rules: [], delay: 0 }
  const token = agent.toLowerCase()
  const groups = []
  let current = null
  let lastWasAgent = false

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim()
    if (!line) continue
    const at = line.indexOf(':')
    if (at < 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    const value = line.slice(at + 1).trim()

    if (key === 'user-agent') {
      if (!lastWasAgent) {
        current = { agents: [], rules: [], delay: null }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
      lastWasAgent = true
      continue
    }
    lastWasAgent = false
    if (!current) continue
    if (key === 'allow' || key === 'disallow') current.rules.push({ allow: key === 'allow', path: value })
    if (key === 'crawl-delay' && Number.isFinite(Number(value))) current.delay = Number(value)
  }

  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && token.includes(a)))
  const chosen = specific.length ? specific : groups.filter((g) => g.agents.includes('*'))
  return {
    rules: chosen.flatMap((g) => g.rules),
    delay: chosen.reduce((max, g) => (g.delay !== null && g.delay > max ? g.delay : max), 0)
  }
}

function toRegExp(path) {
  const escaped = path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp('^' + escaped.replace(/\\\$$/, '$'))
}

export function isAllowed(robots, path) {
  let best = null
  for (const rule of robots.rules) {
    if (!rule.path) continue
    if (!toRegExp(rule.path).test(path)) continue
    const length = rule.path.length
    if (!best || length > best.length || (length === best.length && rule.allow)) {
      best = { length, allow: rule.allow }
    }
  }
  return best ? best.allow : true
}
