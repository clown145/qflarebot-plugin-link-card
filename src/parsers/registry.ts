import type { SiteKind } from '../config.js'
import { arxivParser } from './arxiv.js'
import { blueskyParser } from './bluesky.js'
import { githubParser } from './github.js'
import { hackernewsParser } from './hackernews.js'
import { huggingfaceParser } from './huggingface.js'
import { twitterParser } from './twitter.js'
import type { SiteParserModule } from './types.js'
import { wikipediaParser } from './wikipedia.js'
import { youtubeParser } from './youtube.js'

/**
 * 中心站点注册表：扩展新平台只需新建 `src/parsers/<site>.ts` 并在此登记。
 */
export const SITE_PARSERS: { [K in SiteKind]: SiteParserModule<K> } = {
  github: githubParser,
  arxiv: arxivParser,
  twitter: twitterParser,
  youtube: youtubeParser,
  huggingface: huggingfaceParser,
  hackernews: hackernewsParser,
  wikipedia: wikipediaParser,
  bluesky: blueskyParser,
}

export function getSiteParser<K extends SiteKind>(site: K): SiteParserModule<K> {
  return SITE_PARSERS[site]
}

export function getSiteDisplayName(site: SiteKind): string {
  return SITE_PARSERS[site].displayName
}

const AGGREGATED_PROXY_HOST_SUFFIXES: readonly string[] = Array.from(
  new Set(
    Object.values(SITE_PARSERS).flatMap((mod) => mod.proxyImageHostSuffixes ?? []),
  ),
)

export function getProxyImageHostSuffixes(): readonly string[] {
  return AGGREGATED_PROXY_HOST_SUFFIXES
}
