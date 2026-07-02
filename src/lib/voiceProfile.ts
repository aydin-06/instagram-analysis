// Voice profile extraction — own-account captions only, never run on
// competitor captions. Pure functions: no API calls, no side effects.
// See instagram-analysis-system-design.md §6 for the full spec.

import ctaPatterns from '@/lib/data/cta_patterns.json'

type CtaPatternFile = Record<string, { description: string; phrases: string[] }>
const CTA_PATTERNS = ctaPatterns as CtaPatternFile

export interface VoiceProfile {
  avg_caption_length: number
  exclamation_density: number // avg exclamation marks per caption
  emoji_density: number // avg emoji per caption
  pov: 'first_person' | 'third_person' | 'mixed'
  recurring_themes: Record<string, number> // top 10 keywords, excluding stopwords
  hashtag_patterns: {
    tags: Record<string, number> // { "#tag": occurrenceCount }
    avg_per_post: number
  }
  emoji_usage: Record<string, number> // top 10 emoji by frequency
  cta_patterns: Record<string, number> // { "link_in_bio": 3, "book_now": 1, ... }
}

// Not exhaustive Unicode emoji coverage — sufficient for a POC.
// TODO: consider emoji library for full Unicode coverage
const EMOJI_REGEX =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{2190}-\u{21FF}]/gu

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'in', 'at', 'to', 'for', 'of', 'and', 'or', 'but',
  'with', 'on', 'it', 'this', 'that', 'are', 'was', 'were', 'be', 'been',
  'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would',
  'can', 'could', 'should', 'as', 'from', 'by', 'not', 'no', 'so', 'if',
  'we', 'our', 'us', 'you', 'your', 'i', 'my', 'me', 'they', 'their',
  'he', 'she', 'his', 'her', 'them', 'up', 'out', 'about', 'all',
])

const FIRST_PERSON_WORDS = new Set(['we', 'our', 'us', 'i', 'my', 'me'])

function topN(counts: Record<string, number>, n: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
  )
}

function countAvgPerCaption(captions: string[], pattern: RegExp): number {
  if (captions.length === 0) return 0
  const total = captions.reduce((sum, c) => sum + (c.match(pattern)?.length ?? 0), 0)
  return total / captions.length
}

function deriveAvgCaptionLength(captions: string[]): number {
  if (captions.length === 0) return 0
  // "Average caption length" is ambiguous between word count and character
  // count per the design doc (§6). Using word count here since it's more
  // meaningful for comparing writing style/voice than raw character count.
  // TODO: confirm with developer which unit is expected downstream.
  const totalWords = captions.reduce((sum, c) => sum + c.trim().split(/\s+/).filter(Boolean).length, 0)
  return totalWords / captions.length
}

function derivePov(captions: string[]): VoiceProfile['pov'] {
  if (captions.length === 0) return 'mixed'

  // The exported function signature (extractVoiceProfile(captions: string[]))
  // doesn't carry the business name, so true first-vs-third-person-by-name
  // detection isn't possible here. Approximating: captions containing a
  // first-person word count as first-person; all others are treated as the
  // third-person/proxy bucket.
  // TODO: pass business name through if true third-person-by-name detection
  // is needed later.
  const firstPersonCount = captions.filter(caption => {
    const words = caption.toLowerCase().match(/[a-z']+/g) ?? []
    return words.some(w => FIRST_PERSON_WORDS.has(w))
  }).length

  const ratio = firstPersonCount / captions.length
  if (ratio > 0.6) return 'first_person'
  if (ratio < 0.3) return 'third_person'
  return 'mixed'
}

function deriveRecurringThemes(captions: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const caption of captions) {
    const words = caption.toLowerCase().match(/[a-z']+/g) ?? []
    for (const word of words) {
      if (word.length < 3 || STOPWORDS.has(word)) continue
      counts[word] = (counts[word] ?? 0) + 1
    }
  }
  return topN(counts, 10)
}

function deriveHashtagPatterns(captions: string[]): VoiceProfile['hashtag_patterns'] {
  const tags: Record<string, number> = {}
  let totalTags = 0
  for (const caption of captions) {
    const matches = caption.match(/#([a-zA-Z0-9_]+)/g) ?? []
    totalTags += matches.length
    for (const tag of matches) {
      const normalized = tag.toLowerCase()
      tags[normalized] = (tags[normalized] ?? 0) + 1
    }
  }
  return {
    tags: topN(tags, 10),
    avg_per_post: captions.length === 0 ? 0 : totalTags / captions.length,
  }
}

function deriveEmojiUsage(captions: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const caption of captions) {
    const matches = caption.match(EMOJI_REGEX) ?? []
    for (const emoji of matches) {
      counts[emoji] = (counts[emoji] ?? 0) + 1
    }
  }
  return topN(counts, 10)
}

function detectCtaPatterns(captions: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const caption of captions) {
    const lower = caption.toLowerCase()
    for (const [type, { phrases }] of Object.entries(CTA_PATTERNS)) {
      if (phrases.some(phrase => lower.includes(phrase))) {
        counts[type] = (counts[type] ?? 0) + 1
      }
    }
  }
  return counts
}

export function extractVoiceProfile(captions: string[]): VoiceProfile {
  return {
    avg_caption_length: deriveAvgCaptionLength(captions),
    exclamation_density: countAvgPerCaption(captions, /!/g),
    emoji_density: countAvgPerCaption(captions, EMOJI_REGEX),
    pov: derivePov(captions),
    recurring_themes: deriveRecurringThemes(captions),
    hashtag_patterns: deriveHashtagPatterns(captions),
    emoji_usage: deriveEmojiUsage(captions),
    cta_patterns: detectCtaPatterns(captions),
  }
}
