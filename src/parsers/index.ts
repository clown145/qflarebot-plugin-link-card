import { cardIdFromKey } from '../url-safety.js'
import { parseArxiv } from './arxiv.js'
import { parseBilibili } from './bilibili.js'
import { fetchGithubReadme, parseGithub } from './github.js'
import { parseZhihu } from './zhihu.js'
import type { ExtractedTarget, ParsedLinkData, ParseRuntimeOptions } from './types.js'

export { BARE_BV_REGEX_PATTERN, extractTargets, URL_TRIGGER_REGEX_PATTERN } from './extract.js'
export { fetchGithubReadme }
export {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
} from './types.js'

export interface ResolvedParsedLink {
  id: string
  data: ParsedLinkData
}

export async function parseTarget(target: ExtractedTarget, options: ParseRuntimeOptions): Promise<ResolvedParsedLink> {
  let data: ParsedLinkData
  switch (target.site) {
    case 'bilibili':
      data = await parseBilibili(target, options)
      break
    case 'github':
      data = await parseGithub(target, options)
      break
    case 'arxiv':
      data = await parseArxiv(target, options)
      break
    case 'zhihu':
      data = await parseZhihu(target, options)
      break
  }
  const id = await cardIdFromKey(data.canonicalKey)
  return { id, data }
}
