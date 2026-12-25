export const MAX_PRICE_AGE = 30000
export const MAX_USD_AGE = 120000
export const MAX_HEARTBEAT_AGE = 15000
export const FUTURE_TOLERANCE = 5000

export const CENTRAL_PRODUCT_CODES = {
  hasAltin: 'ALTIN',
  gramAltin: 'KULCEALTIN',
  ayar22: 'AYAR22',
  yeniCeyrek: 'CEYREK_YENI',
  eskiCeyrek: 'CEYREK_ESKI',
  yeniYarim: 'YARIM_YENI',
  eskiYarim: 'YARIM_ESKI',
  yeniTam: 'TEK_YENI',
  eskiTam: 'TEK_ESKI',
  yeniAta: 'ATA_YENI',
  eskiAta: 'ATA_ESKI',
  ons: 'ONS',
  dolar: 'USDTRY',
}

export const ALLOWED_CODES = new Set(
  Object.values(CENTRAL_PRODUCT_CODES)
)

export const REQUIRED_CODES = [
  'ALTIN',
  'KULCEALTIN',
  'AYAR22',
  'CEYREK_YENI',
  'CEYREK_ESKI',
  'YARIM_YENI',
  'YARIM_ESKI',
  'TEK_YENI',
  'TEK_ESKI',
  'ATA_YENI',
  'ATA_ESKI',
]

// ==========================================
// TARIH KONTROLLERI
// ==========================================

export function parseTimestamp(value) {
  if (typeof value !== 'string' || !value) {
    return null
  }

  const timestamp = Date.parse(value)

  return Number.isFinite(timestamp)
    ? timestamp
    : null
}

export function getMaxAge(code) {
  return code === 'USDTRY'
    ? MAX_USD_AGE
    : MAX_PRICE_AGE
}

export function isFresh(
  timestamp,
  maxAge,
  now = Date.now()
) {
  if (!Number.isFinite(timestamp)) {
    return false
  }

  const age = now - timestamp

  return (
    age >= -FUTURE_TOLERANCE &&
    age <= maxAge
  )
}

export function formatSourceTime(timestamp) {
  const parts = new Intl.DateTimeFormat('tr-TR', {
    timeZone: 'Europe/Istanbul',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestamp))

  const values = Object.fromEntries(
    parts.map(part => [
      part.type,
      part.value,
    ])
  )

  return (
    `${values.day}-${values.month}-${values.year}` +
    ` ${values.hour}:${values.minute}:${values.second}`
  )
}

// ==========================================
// FIYAT DOGRULAMA
// ==========================================

export function normalizePrice(row) {
  if (!row || !ALLOWED_CODES.has(row.code)) {
    return null
  }

  const buy = Number(row.buy)
  const sell = Number(row.sell)

  const sourceTimestamp =
    parseTimestamp(row.source_time)

  const receivedAt =
    parseTimestamp(row.received_at)

  const updatedAt =
    parseTimestamp(row.updated_at)

  if (
    !Number.isFinite(buy) ||
    !Number.isFinite(sell) ||
    buy <= 0 ||
    sell <= 0 ||
    sell < buy ||
    buy >= 1000000000 ||
    sell >= 1000000000 ||
    sourceTimestamp === null ||
    receivedAt === null ||
    updatedAt === null
  ) {
    return null
  }

  const raw =
    row.raw_data &&
    typeof row.raw_data === 'object'
      ? row.raw_data
      : {}

  const sourceTime =
    formatSourceTime(sourceTimestamp)

  return {
    code: row.code,
    buy,
    sell,
    sourceTimestamp,
    sourceTime,
    receivedAt,
    updatedAt,

    raw: {
      ...raw,
      code: row.code,
      alis: buy,
      satis: sell,
      tarih: sourceTime,
    },
  }
}

// ==========================================
// ESKI VERI KORUMASI
// ==========================================

export function comparePriceVersion(
  incoming,
  previous
) {
  const fields = [
    'sourceTimestamp',
    'receivedAt',
    'updatedAt',
  ]

  for (const field of fields) {
    if (incoming[field] > previous[field]) {
      return 1
    }

    if (incoming[field] < previous[field]) {
      return -1
    }
  }

  return 0
}

export function mergePriceIntoCache(cache, row) {
  const normalized = normalizePrice(row)

  if (!normalized) {
    if (ALLOWED_CODES.has(row?.code)) {
      cache.delete(row.code)
    }

    return false
  }

  const previous = cache.get(normalized.code)

  if (previous) {
    const comparison = comparePriceVersion(
      normalized,
      previous
    )

    if (comparison < 0) {
      return false
    }

    if (
      comparison === 0 &&
      (
        normalized.buy !== previous.buy ||
        normalized.sell !== previous.sell
      )
    ) {
      return false
    }
  }

  cache.set(normalized.code, normalized)

  return true
}

// ==========================================
// HEARTBEAT KORUMASI
// ==========================================

export function mergeFeedStatus(
  previous,
  incoming
) {
  if (!incoming || Number(incoming.id) !== 1) {
    return previous
  }

  const heartbeat =
    parseTimestamp(incoming.heartbeat_at)

  if (heartbeat === null) {
    return null
  }

  const previousHeartbeat =
    parseTimestamp(previous?.heartbeat_at)

  if (
    previousHeartbeat !== null &&
    heartbeat < previousHeartbeat
  ) {
    return previous
  }

  return incoming
}

// ==========================================
// CANLI FIYATLAR
// ==========================================

export function getFreshPrices(
  cache,
  now = Date.now()
) {
  const result = {}

  for (const [code, price] of cache) {
    const maxAge = getMaxAge(code)

    if (
      isFresh(price.sourceTimestamp, maxAge, now) &&
      isFresh(price.receivedAt, maxAge, now) &&
      isFresh(price.updatedAt, maxAge, now)
    ) {
      result[code] = price
    }
  }

  return result
}

// ==========================================
// SON KAYITLI REFERANS FIYATLAR
// ==========================================

export function getReferencePrices(
  cache,
  now = Date.now()
) {
  const result = {}

  for (const [code, price] of cache) {
    if (!ALLOWED_CODES.has(code) || !price) {
      continue
    }

    if (
      !Number.isFinite(price.buy) ||
      !Number.isFinite(price.sell) ||
      price.buy <= 0 ||
      price.sell < price.buy ||
      price.buy >= 1000000000 ||
      price.sell >= 1000000000
    ) {
      continue
    }

    const validTimes = [
      price.sourceTimestamp,
      price.receivedAt,
      price.updatedAt,
    ].every(time =>
      Number.isFinite(time) &&
      time > 0 &&
      time <= now + FUTURE_TOLERANCE
    )

    if (!validTimes) {
      continue
    }

    result[code] = price
  }

  // Eksik fiyat listesi referans olarak kullanilmaz.

  return REQUIRED_CODES.every(
    code => Boolean(result[code])
  )
    ? result
    : {}
}

// ==========================================
// MERKEZI PIYASA DURUMU
// ==========================================

export function evaluateCentralState({
  priceCache = new Map(),
  feedStatus = null,
  running = false,
  initialized = false,
  realtimeConnected = false,
  databaseHealthy = false,
  lastError = null,
  now = Date.now(),
} = {}) {
  const freshPrices =
    getFreshPrices(priceCache, now)

  const missingCodes =
    REQUIRED_CODES.filter(
      code => !freshPrices[code]
    )

  const heartbeat =
    parseTimestamp(feedStatus?.heartbeat_at)

  const lastPublish =
    parseTimestamp(feedStatus?.last_publish_at)

  const lastData =
    parseTimestamp(feedStatus?.last_data_at)

  const heartbeatFresh = isFresh(
    heartbeat,
    MAX_HEARTBEAT_AGE,
    now
  )

  const serverConnected =
    heartbeatFresh &&
    feedStatus?.connected === true &&
    feedStatus?.status === 'connected'

  const publicationFresh = isFresh(
    lastPublish,
    MAX_PRICE_AGE,
    now
  )

  const dataFresh = isFresh(
    lastData,
    MAX_PRICE_AGE,
    now
  )

  const allProductsReady =
    missingCodes.length === 0

  const isLive =
    running &&
    initialized &&
    realtimeConnected &&
    databaseHealthy &&
    serverConnected &&
    publicationFresh &&
    dataFresh &&
    allProductsReady

  // Son kayitlar canli veriden ayri tutulur.

  const referencePrices =
    running &&
    initialized &&
    realtimeConnected &&
    databaseHealthy
      ? getReferencePrices(priceCache, now)
      : {}

  const referenceTime =
    REQUIRED_CODES.every(
      code => referencePrices[code]
    )
      ? Math.min(
          ...REQUIRED_CODES.map(
            code => referencePrices[code].sourceTimestamp
          )
        )
      : null

  let status = 'live'
  let statusText = 'Canlı'

  if (!running) {
    status = 'offline'
    statusText = 'Merkezi servis kapalı'

  } else if (!realtimeConnected) {
    status = 'connecting'
    statusText = 'Realtime bağlantısı bekleniyor'

  } else if (!initialized) {
    status = 'connecting'
    statusText = 'Merkezi veriler yükleniyor'

  } else if (!databaseHealthy) {
    status = 'error'
    statusText = 'Supabase bağlantı hatası'

  } else if (!heartbeatFresh) {
    status = 'offline'
    statusText = 'Merkezi sunucu yanıt vermiyor'

  } else if (!serverConnected) {
    status = 'offline'
    statusText = 'Merkezi fiyat akışı kapalı'

  } else if (!publicationFresh || !dataFresh) {
    status = 'stale'
    statusText = 'Güncel veri bekleniyor'

  } else if (!allProductsReady) {
    status = 'stale'
    statusText = 'Eksik fiyat verisi'
  }

  return {
    prices: isLive ? freshPrices : {},

    referencePrices,
    referenceTime,

    status,
    statusText,
    isLive,

    allProductsReady:
      isLive && allProductsReady,

    realtimeConnected,
    databaseHealthy,
    serverConnected,

    productCount:
      Object.keys(freshPrices).length,

    missingCodes,

    lastUpdateTime: lastData,
    lastHeartbeat: heartbeat,
    lastPublishTime: lastPublish,

    error: lastError,
    source: 'Harem Altın',
  }
}