import { cardIdFromKey } from '../url-safety.js'
import { fetchGithubReadme } from './github.js'
import { fetchHuggingFaceReadme } from './huggingface.js'
import { getProxyImageHostSuffixes, getSiteDisplayName, getSiteParser, SITE_PARSERS } from './registry.js'
import type { ExtractedTarget, ParsedLinkData, ParseRuntimeOptions, SiteParserModule } from './types.js'

export { extractTargets, URL_TRIGGER_REGEX_PATTERN } from './extract.js'
export { fetchGithubReadme, fetchHuggingFaceReadme }
export { getProxyImageHostSuffixes, getSiteDisplayName, getSiteParser, SITE_PARSERS }
export {
  computeRemainingTimeout,
  ParseError,
  type ExtractedTarget,
  type MetricItem,
  type ParsedLinkData,
  type ParseRuntimeOptions,
  type SiteParserModule,
} from './types.js'

export interface ResolvedParsedLink {
  id: string
  data: ParsedLinkData
}

export async function parseTarget(target: ExtractedTarget, options: ParseRuntimeOptions): Promise<ResolvedParsedLink> {
  const parser = getSiteParser(target.site) as SiteParserModule
  const data = await parser.parse(target as never, options)
  const id = await cardIdFromKey(data.canonicalKey)
  return { id, data }
}
