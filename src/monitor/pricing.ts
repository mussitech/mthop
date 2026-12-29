export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const DEFAULT_PRICE: ModelPrice = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
}

const OPUS_PRICE: ModelPrice = {
  input: 15,
  output: 75,
  cacheRead: 1.5,
  cacheWrite: 18.75,
}

const OPUS_4_5_PLUS_PRICE: ModelPrice = {
  input: 5,
  output: 25,
  cacheRead: 0.5,
  cacheWrite: 6.25,
}

const SONNET_PRICE: ModelPrice = {
  input: 3,
  output: 15,
  cacheRead: 0.3,
  cacheWrite: 3.75,
}

const HAIKU_PRICE: ModelPrice = {
  input: 0.8,
  output: 4,
  cacheRead: 0.08,
  cacheWrite: 1,
}

const GEMINI_PRO_PRICE: ModelPrice = {
  input: 1.25,
  output: 10,
  cacheRead: 0.125,
  cacheWrite: 1.25,
}

const GEMINI_FLASH_PRICE: ModelPrice = {
  input: 0.3,
  output: 2.5,
  cacheRead: 0.03,
  cacheWrite: 0.3,
}

/** USD per 1M tokens for a model identifier. */
export function modelPricing(model: string | null | undefined): ModelPrice {
  const name = (model ?? '').toLowerCase()
  if (!name) return DEFAULT_PRICE
  if (name.includes('opus')) {
    if (/opus[-_]?(4[-_.]?[5-9]|5|[6-9])/.test(name)) return OPUS_4_5_PLUS_PRICE
    return OPUS_PRICE
  }
  if (name.includes('sonnet')) return SONNET_PRICE
  if (name.includes('haiku')) return HAIKU_PRICE
  if (name.includes('flash') || name.includes('helium') || name.includes('hydrogen')) {
    return GEMINI_FLASH_PRICE
  }
  if (
    name.includes('gemini') ||
    name.includes('neon') ||
    name.includes('carbon') ||
    name.includes('orchestrator') ||
    name.includes('pro')
  ) {
    return GEMINI_PRO_PRICE
  }
  return DEFAULT_PRICE
}

export function estimateCostUsd(model: string | null | undefined, tokens: TokenCounts): number {
  const price = modelPricing(model)
  const perMillion = 1_000_000
  return (
    (tokens.input * price.input +
      tokens.output * price.output +
      tokens.cacheRead * price.cacheRead +
      tokens.cacheWrite * price.cacheWrite) /
    perMillion
  )
}

export function modelContextLimit(
  model: string | null | undefined,
  observedContextTokens = 0,
): number {
  const name = (model ?? '').toLowerCase()
  if (name.includes('1m')) return 1_000_000
  if (
    name.includes('gemini') ||
    name.includes('flash') ||
    name.includes('neon') ||
    name.includes('carbon') ||
    name.includes('helium') ||
    name.includes('hydrogen') ||
    name.includes('orchestrator')
  ) {
    return 1_000_000
  }
  if (/(?:claude-)?(?:opus|sonnet|haiku)-5(?:[.\-_]|$)/.test(name)) {
    return observedContextTokens > 256_000 ? 1_000_000 : 256_000
  }
  if (observedContextTokens > 256_000) return 1_000_000
  if (observedContextTokens > 200_000) return 256_000
  return 200_000
}
