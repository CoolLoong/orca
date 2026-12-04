import type SyncDatabase from '../../sqlite/sync-database'
import type { SessionSearchScope } from './session-search-engine-types'
import type { MessageRow } from './session-search-hit-ranking'
import type { SessionRowFilter } from './session-search-row-filter'
import {
  andExpression,
  scopedExpression,
  type SessionSearchQueryPlan
} from './session-search-query-planner'

const TRIGRAM_MIN_CHARS = 3
const CONVERSATION_COLUMNS = ['user_text', 'assistant_text']
const ALL_COLUMNS = [...CONVERSATION_COLUMNS, 'tool_text']

export type CjkMatch = {
  conditions: string[]
  params: string[]
  score: string
}

export function cjkColumns(scope: SessionSearchScope): string[] {
  return scope === 'all' ? ALL_COLUMNS : CONVERSATION_COLUMNS
}

export function planCjkMatch(plan: SessionSearchQueryPlan, scope: SessionSearchScope): CjkMatch {
  const conditions: string[] = []
  const params: string[] = []
  const columns = cjkColumns(scope)
  const long = plan.cjkRuns.filter((run) => [...run].length >= TRIGRAM_MIN_CHARS)
  if (long.length > 0) {
    conditions.push('messages_cjk_fts MATCH ?')
    params.push(scopedExpression(scope, andExpression(long)))
  }
  for (const run of plan.cjkRuns.filter((candidate) => [...candidate].length < TRIGRAM_MIN_CHARS)) {
    conditions.push(
      `(${columns.map((column) => `messages_cjk_fts.${column} LIKE ?`).join(' OR ')})`
    )
    params.push(...columns.map(() => `%${run}%`))
  }
  if (plan.cjkRest.length > 0) {
    conditions.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)')
    params.push(scopedExpression(scope, andExpression(plan.cjkRest)))
  }
  const weights = scope === 'all' ? '3.0, 2.0, 1.0' : '3.0, 2.0, 0.0'
  return {
    conditions,
    params,
    score: long.length > 0 ? `-bm25(messages_cjk_fts, ${weights})` : '1.0'
  }
}

export function queryCjkMessages(
  db: SyncDatabase,
  plan: SessionSearchQueryPlan,
  scope: {
    scope: SessionSearchScope
    filter: SessionRowFilter
    sort: 'relevance' | 'newest'
    candidateLimit: number
  }
): MessageRow[] {
  const { filter, sort, candidateLimit } = scope
  const cjk = planCjkMatch(plan, scope.scope)
  const eligible = filter.conditions.length
    ? ` AND m.session_row_id IN (SELECT id FROM sessions WHERE ${filter.conditions.join(' AND ')})`
    : ''
  const matched = `SELECT messages_cjk_fts.rowid AS rowid, ${cjk.score} AS score,
    m.session_row_id, m.role, m.ts, s.updated_at
    FROM messages_cjk_fts JOIN messages m ON m.id = messages_cjk_fts.rowid
    JOIN sessions s ON s.id = m.session_row_id WHERE ${cjk.conditions.join(' AND ')}${eligible}`
  const order = sort === 'newest' ? 'updated_at DESC, score DESC' : 'score DESC'
  const sql = `WITH matched AS MATERIALIZED (${matched})
    SELECT rowid, max(score) AS score, session_row_id, role, ts FROM matched
    GROUP BY session_row_id ORDER BY ${order} LIMIT ${candidateLimit}`
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: grouped query selects exactly the MessageRow columns.
  return db.prepare(sql).all(...cjk.params, ...filter.values) as MessageRow[]
}
