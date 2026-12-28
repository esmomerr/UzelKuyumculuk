import 'dotenv/config'
import { io } from 'socket.io-client'
import { createClient } from '@supabase/supabase-js'

// ==========================================
// ORTAM DEGISKENLERI
// ==========================================

const SUPABASE_URL = process.env.SUPABASE_URL

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY

const DATSHOP_SOCKET_URL =
  process.env.DATSHOP_SOCKET_URL

const DATSHOP_SOCKET_KEY =
  process.env.DATSHOP_SOCKET_KEY

const DATSHOP_SOCKET_EVENT =
  process.env.DATSHOP_SOCKET_EVENT || 'price_changed'

const DRY_RUN = process.env.DRY_RUN !== 'false'

const DISTRIBUTION_AUTHORIZED =
  process.env.DATSHOP_DISTRIBUTION_AUTHORIZED === 'true'

const PUBLISH_INTERVAL = 1000
const HEARTBEAT_INTERVAL = 1000

const MAX_SOURCE_AGE = 30000
const MAX_USD_SOURCE_AGE = 120000
const MAX_FUTURE_TOLERANCE = 5000

const EXPECTED_SOURCE = 'galaxy2'

// ==========================================
// OTOMATIK BAGLANTI AYARLARI
// ==========================================

const RECONNECT_INTERVAL = 60000
const STALE_STREAM_TIMEOUT = 120000
const WATCHDOG_INTERVAL = 5000

// ==========================================
// ORTAM KONTROLU
// ==========================================

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error('Supabase bilgileri eksik.')
}

if (!DATSHOP_SOCKET_URL || !DATSHOP_SOCKET_KEY) {
  throw new Error('DatShop bilgileri eksik.')
}

if (!DRY_RUN && !DISTRIBUTION_AUTHORIZED) {
  throw new Error('Veri dagitim izni dogrulanmadi.')
}

// ==========================================
// SUPABASE
// ==========================================

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: (url, options = {}) => {
        const timeout = AbortSignal.timeout(10000)

        const signal = options.signal
          ? AbortSignal.any([options.signal, timeout])
          : timeout

        return fetch(url, {
          ...options,
          signal,
        })
      },
    },
  }
)

// ==========================================
// URUN KODLARI
// ==========================================

const REQUIRED_CODES = [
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

const ALLOWED_CODES = new Set([
  ...REQUIRED_CODES,
  'ONS',
  'USDTRY',
])

// ==========================================
// SUNUCU DURUMU
// ==========================================

const latestPrices = new Map()
const publishedPrices = new Map()

let socket = null
let timer = null
let activeTask = null

let reconnectTimer = null
let watchdogTimer = null
let lastCompletePricesAt = null

let connected = false
let shuttingDown = false
let databaseHealthy = true

let connectionStatus = 'connecting'
let previousStatus = null
let connectionVersion = 0

let lastReceivedAt = null
let lastPublishAt = null
let lastHeartbeatAt = 0

let acceptedCount = 0
let rejectedCount = 0
let publishedCount = 0

// ==========================================
// YARDIMCI FONKSIYONLAR
// ==========================================

function toISO(timestamp) {
  return timestamp
    ? new Date(timestamp).toISOString()
    : null
}

function getMaxAge(code) {
  return code === 'USDTRY'
    ? MAX_USD_SOURCE_AGE
    : MAX_SOURCE_AGE
}

function parseSourceTime(value) {
  if (typeof value !== 'string') {
    return null
  }

  const validFormat =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

  if (!validFormat.test(value)) {
    return null
  }

  const timestamp = Date.parse(value)

  return Number.isFinite(timestamp)
    ? timestamp
    : null
}

function isValidPrice(buy, sell) {
  return (
    Number.isFinite(buy) &&
    Number.isFinite(sell) &&
    buy > 0 &&
    sell > 0 &&
    sell >= buy &&
    buy < 1000000000 &&
    sell < 1000000000
  )
}

function isFreshPrice(price, now = Date.now()) {
  if (!price) return false

  const sourceAge =
    now - price.sourceTimestamp

  const receivedAge =
    now - price.receivedTimestamp

  return (
    sourceAge >= -MAX_FUTURE_TOLERANCE &&
    sourceAge <= getMaxAge(price.code) &&
    receivedAge >= 0 &&
    receivedAge <= getMaxAge(price.code)
  )
}

function createSignature(price) {
  return JSON.stringify([
    price.code,
    price.buy,
    price.sell,
    price.sourceTimestamp,
    price.raw_data.kapanis,
  ])
}

function resetPrices() {
  connectionVersion++

  latestPrices.clear()
  publishedPrices.clear()

  lastReceivedAt = null
  lastPublishAt = null
}

// ==========================================
// DATSHOP FIYAT VERILERINI ISLE
// ==========================================

function handlePriceChanged(payload) {
  if (
    shuttingDown ||
    !connected ||
    !Array.isArray(payload)
  ) {
    return
  }

  const now = Date.now()

  let receivedRequired = false

  for (const item of payload) {
    if (!item || typeof item !== 'object') {
      continue
    }

    const code = item.symbol

    if (!ALLOWED_CODES.has(code)) {
      continue
    }

    // Yalnizca dogrulanan veri kaynagi.
    if (
      item.source !== EXPECTED_SOURCE ||
      item.fallback !== false ||
      item.primary_source_symbol !== `G2_${code}`
    ) {
      rejectedCount++
      latestPrices.delete(code)
      continue
    }

    const sourceTimestamp =
      parseSourceTime(item.timestamp) ??
      parseSourceTime(item.timestamp_utc)

    if (sourceTimestamp === null) {
      rejectedCount++
      continue
    }

    const previous = latestPrices.get(code)

    if (
      previous &&
      sourceTimestamp < previous.sourceTimestamp
    ) {
      rejectedCount++
      continue
    }

    const sourceAge = now - sourceTimestamp

    if (
      sourceAge > getMaxAge(code) ||
      sourceAge < -MAX_FUTURE_TOLERANCE
    ) {
      rejectedCount++
      continue
    }

    const buy = Number(
      Number(item.bid).toFixed(4)
    )

    const sell = Number(
      Number(item.ask).toFixed(4)
    )

    if (!isValidPrice(buy, sell)) {
      rejectedCount++
      latestPrices.delete(code)
      continue
    }

    const close = Number(
      item.close ?? item.kapanis
    )

    const price = {
      code,
      buy,
      sell,

      sourceTimestamp,
      receivedTimestamp: now,

      source_time: toISO(sourceTimestamp),
      received_at: toISO(now),

      raw_data: {
        code,
        alis: buy,
        satis: sell,

        tarih:
          item.timestamp ?? item.timestamp_utc,

        kapanis:
          Number.isFinite(close) && close > 0
            ? close
            : null,

        provider: 'datshop',
        source: item.source,
      },
    }

    price.signature = createSignature(price)

    latestPrices.set(code, price)

    acceptedCount++
    lastReceivedAt = now

    if (REQUIRED_CODES.includes(code)) {
      receivedRequired = true
    }
  }

  // Zorunlu urunlerin tamami guncelse
  // veri akisi kontrol zamanini yenile.

  if (
    receivedRequired &&
    hasRequiredProducts(getFreshPrices())
  ) {
    lastCompletePricesAt = now
  }
}

// ==========================================
// GUNCEL FIYATLAR
// ==========================================

function getFreshPrices() {
  if (!connected) return []

  return [...latestPrices.values()].filter(
    (price) => isFreshPrice(price)
  )
}

function hasRequiredProducts(prices) {
  const codes = new Set(
    prices.map((price) => price.code)
  )

  return REQUIRED_CODES.every(
    (code) => codes.has(code)
  )
}

function markPublished(price, updatedAt) {
  publishedPrices.set(price.code, {
    ...price,
    updatedAt,
  })

  lastPublishAt = Math.max(
    lastPublishAt || 0,
    updatedAt
  )
}

// ==========================================
// SUPABASE FIYAT AKTARIMI
// ==========================================

async function publishPrices() {
  if (!connected || shuttingDown) {
    return
  }

  const freshPrices = getFreshPrices()

  if (!hasRequiredProducts(freshPrices)) {
    return
  }

  const changedPrices = freshPrices.filter(
    (price) =>
      publishedPrices.get(price.code)?.signature !==
      price.signature
  )

  if (changedPrices.length === 0) {
    return
  }

  if (DRY_RUN) {
    changedPrices.forEach((price) => {
      markPublished(price, Date.now())
    })

    console.log(
      '[DRY RUN] Hazir urun:',
      freshPrices.length,
      '/ 13'
    )

    return
  }

  const version = connectionVersion

  const rows = changedPrices.map((price) => ({
    code: price.code,
    buy: price.buy,
    sell: price.sell,

    source_time: price.source_time,
    received_at: price.received_at,

    raw_data: price.raw_data,
  }))

  const { data, error } = await supabase.rpc(
    'publish_harem_prices',
    {
      p_prices: rows,
    }
  )

  if (error) {
    throw new Error('SQL fiyat aktarimi basarisiz.')
  }

  if (
    !connected ||
    version !== connectionVersion ||
    shuttingDown
  ) {
    return
  }

  const affectedCount = Number(data)

  if (
    !Number.isInteger(affectedCount) ||
    affectedCount < 0 ||
    affectedCount > rows.length
  ) {
    throw new Error('Gecersiz aktarim sonucu.')
  }

  if (affectedCount === rows.length) {
    const now = Date.now()

    changedPrices.forEach((price) => {
      markPublished(price, now)
    })
  } else {
    const result = await supabase
      .from('harem_live_prices')
      .select(
        'code,buy,sell,source_time,received_at,updated_at,raw_data'
      )
      .in(
        'code',
        changedPrices.map((price) => price.code)
      )

    if (result.error) {
      throw new Error('Fiyat kaydi dogrulanamadi.')
    }

    if (
      !connected ||
      version !== connectionVersion ||
      shuttingDown
    ) {
      return
    }

    const savedRows = new Map(
      (result.data || []).map(
        (row) => [row.code, row]
      )
    )

    for (const price of changedPrices) {
      const saved = savedRows.get(price.code)

      if (!saved) continue

      const samePrice =
        Number(saved.buy) === price.buy &&
        Number(saved.sell) === price.sell &&
        Date.parse(saved.source_time) ===
          price.sourceTimestamp &&
        (saved.raw_data?.kapanis ?? null) ===
          price.raw_data.kapanis &&
        saved.raw_data?.provider === 'datshop' &&
        saved.raw_data?.source === EXPECTED_SOURCE

      const updatedAt =
        Date.parse(saved.updated_at)

      const receivedAt =
        Date.parse(saved.received_at)

      if (
        samePrice &&
        Number.isFinite(updatedAt) &&
        Number.isFinite(receivedAt) &&
        Date.now() - updatedAt <= getMaxAge(price.code)
      ) {
        markPublished(
          {
            ...price,
            receivedTimestamp: receivedAt,
          },
          updatedAt
        )
      }
    }
  }

  publishedCount += affectedCount
  databaseHealthy = true

  console.log(
    '[SUPABASE]',
    affectedCount,
    'urun guncellendi.'
  )
}

// ==========================================
// MERKEZI BAGLANTI DURUMU
// ==========================================

async function publishHeartbeat(
  forceOffline = false
) {
  const now = Date.now()

  const freshPrices = forceOffline
    ? []
    : getFreshPrices()

  const freshPublishedPrices =
    [...publishedPrices.values()].filter(
      (price) =>
        isFreshPrice(price, now) &&
        now - price.updatedAt <= getMaxAge(price.code)
    )

  const ready =
    !forceOffline &&
    connected &&
    databaseHealthy &&
    hasRequiredProducts(freshPrices) &&
    hasRequiredProducts(freshPublishedPrices) &&
    lastPublishAt !== null &&
    now - lastPublishAt <= MAX_SOURCE_AGE

  let status = connectionStatus

  if (forceOffline) {
    status = 'offline'
  } else if (!databaseHealthy) {
    status = 'error'
  } else if (connected) {
    status = ready
      ? 'connected'
      : 'connecting'
  }

  if (
    !forceOffline &&
    previousStatus === status &&
    now - lastHeartbeatAt < HEARTBEAT_INTERVAL
  ) {
    return
  }

  const heartbeat = {
    id: 1,

    connected: ready,
    status,

    last_data_at: toISO(lastReceivedAt),
    last_publish_at: toISO(lastPublishAt),
    heartbeat_at: toISO(now),

    product_count: freshPrices.length,
    accepted_count: acceptedCount,
    rejected_count: rejectedCount,
  }

  if (!DRY_RUN) {
    const { error } = await supabase
      .from('harem_feed_status')
      .upsert(heartbeat, {
        onConflict: 'id',
      })

    if (error) {
      databaseHealthy = false

      throw new Error(
        'Sunucu durumu aktarilamadi.'
      )
    }
  }

  previousStatus = status
  lastHeartbeatAt = now
  databaseHealthy = true

  console.log(
    '[HEARTBEAT]',
    status,

    '| Urun:',
    freshPrices.length,
    '/ 13',

    '| Hazir:',
    ready ? 'EVET' : 'HAYIR',

    '| Aktarilan:',
    publishedCount
  )
}

// ==========================================
// SUNUCU DONGUSU
// ==========================================

async function cycle() {
  try {
    await publishPrices()
  } catch {
    databaseHealthy = false

    console.error(
      '[SUPABASE] Fiyat aktarim hatasi.'
    )
  }

  try {
    await publishHeartbeat()
  } catch {
    console.error(
      '[SUPABASE] Durum aktarim hatasi.'
    )
  }
}

function runCycle() {
  if (shuttingDown || activeTask) {
    return
  }

  activeTask = cycle().finally(() => {
    activeTask = null
  })
}

// ==========================================
// DATSHOP BAGLANTISINI KAPAT
// ==========================================

function closeDatShopSocket() {
  const oldSocket = socket

  socket = null
  connected = false
  lastCompletePricesAt = null

  resetPrices()

  if (oldSocket) {
    oldSocket.removeAllListeners()
    oldSocket.disconnect()
  }
}

// ==========================================
// OTOMATIK YENIDEN BAGLANMA
// ==========================================

function scheduleReconnect(
  delay = RECONNECT_INTERVAL
) {
  if (
    shuttingDown ||
    reconnectTimer !== null
  ) {
    return
  }

  console.log(
    '[DATSHOP] Yeniden baglanti denemesi:',
    delay / 1000,
    'saniye sonra.'
  )

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null

    connectDatShop()
  }, delay)
}

// ==========================================
// BAGLANTI HATASI YONETIMI
// ==========================================

function handleConnectionFailure(
  currentSocket,
  status
) {
  if (
    shuttingDown ||
    socket !== currentSocket
  ) {
    return
  }

  closeDatShopSocket()

  connectionStatus = status

  runCycle()

  scheduleReconnect()
}

// ==========================================
// DATSHOP SOCKET.IO BAGLANTISI
// ==========================================

function connectDatShop() {
  if (
    shuttingDown ||
    socket !== null
  ) {
    return
  }

  connectionStatus = 'connecting'

  const currentSocket = io(
    DATSHOP_SOCKET_URL,
    {
      auth: {
        socket_key: DATSHOP_SOCKET_KEY,
      },

      query: {
        socket_key: DATSHOP_SOCKET_KEY,
      },

      transports: [
        'polling',
        'websocket',
      ],

      forceNew: true,

      // Yeniden baglantiyi kendi mekanizmamiz
      // yonetir. Cift baglanti olusturulmaz.
      reconnection: false,

      timeout: 10000,
      autoConnect: false,
    }
  )

  socket = currentSocket

  // ========================================
  // BAGLANTI BASARILI
  // ========================================

  currentSocket.on('connect', () => {
    if (
      shuttingDown ||
      socket !== currentSocket
    ) {
      return
    }

    resetPrices()

    connected = true
    connectionStatus = 'connected'
    lastCompletePricesAt = Date.now()

    console.log(
      '[DATSHOP] Baglanti basarili.'
    )

    runCycle()
  })

  // ========================================
  // FIYAT GUNCELLEMELERI
  // ========================================

  currentSocket.on(
    DATSHOP_SOCKET_EVENT,
    (payload) => {
      if (
        shuttingDown ||
        socket !== currentSocket
      ) {
        return
      }

      handlePriceChanged(payload)
    }
  )

  // ========================================
  // BAGLANTI KESILDI
  // ========================================

  currentSocket.on('disconnect', () => {
    if (
      shuttingDown ||
      socket !== currentSocket
    ) {
      return
    }

    console.warn(
      '[DATSHOP] Baglanti kesildi.'
    )

    handleConnectionFailure(
      currentSocket,
      'offline'
    )
  })

  // ========================================
  // BAGLANTI HATASI
  // ========================================

  currentSocket.on('connect_error', () => {
    if (
      shuttingDown ||
      socket !== currentSocket
    ) {
      return
    }

    console.error(
      '[DATSHOP] Baglanti hatasi.'
    )

    handleConnectionFailure(
      currentSocket,
      'error'
    )
  })

  currentSocket.connect()
}

// ==========================================
// OTOMATIK VERI AKISI KONTROLU
// ==========================================

function watchDataStream() {
  if (shuttingDown) return

  // Socket kapaliysa yeniden baglanti planla.

  if (!socket) {
    scheduleReconnect()
    return
  }

  if (
    !connected ||
    lastCompletePricesAt === null
  ) {
    return
  }

  const now = Date.now()

  // Guncel urun akisi 120 saniye boyunca
  // saglanamazsa baglantiyi yenile.

  if (
    now - lastCompletePricesAt <
    STALE_STREAM_TIMEOUT
  ) {
    return
  }

  console.warn(
    '[DATSHOP] Guncel fiyat akisi durdu. Baglanti yenileniyor.'
  )

  closeDatShopSocket()

  connectionStatus = 'offline'

  runCycle()

  scheduleReconnect(0)
}

// ==========================================
// SUNUCUYU BASLAT
// ==========================================

async function startServer() {
  console.log(
    '===================================='
  )

  console.log(
    'UZEL KUYUMCULUK - PIYASA SUNUCUSU'
  )

  console.log(
    '===================================='
  )

  console.log(
    '[SERVER] Veri kaynagi: DATSHOP'
  )

  console.log(
    '[SERVER] Kaynak: galaxy2'
  )

  console.log(
    '[SERVER] Test modu:',
    DRY_RUN
  )

  console.log(
    '[SERVER] Dagitim izni:',
    DISTRIBUTION_AUTHORIZED
  )

  await publishHeartbeat()

  if (shuttingDown) return

  connectDatShop()

  timer = setInterval(
    runCycle,
    PUBLISH_INTERVAL
  )

  watchdogTimer = setInterval(
    watchDataStream,
    WATCHDOG_INTERVAL
  )

  console.log(
    '[SERVER] Merkezi sunucu baslatildi.'
  )
}

// ==========================================
// GUVENLI KAPATMA
// ==========================================

async function shutdown() {
  if (shuttingDown) return

  shuttingDown = true
  connected = false
  connectionStatus = 'offline'

  clearInterval(timer)
  clearInterval(watchdogTimer)
  clearTimeout(reconnectTimer)

  reconnectTimer = null

  closeDatShopSocket()

  if (activeTask) {
    await activeTask
  }

  resetPrices()

  try {
    await publishHeartbeat(true)
  } catch {
    console.error(
      '[SERVER] Kapanis durumu aktarilamadi.'
    )
  }

  console.log(
    '[SERVER] Sunucu kapatildi.'
  )

  process.exitCode = 0
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

startServer().catch(() => {
  console.error(
    '[SERVER] Baslatma hatasi. Supabase ve ortam ayarlarini kontrol edin.'
  )

  process.exitCode = 1
})