
import 'dotenv/config'

import { io } from 'socket.io-client'

import { createClient } from '@supabase/supabase-js'

// ==========================================
// ORTAM DEGISKENLERI
// ==========================================

const SUPABASE_URL =
  process.env.SUPABASE_URL

const SUPABASE_SERVICE_ROLE_KEY =
  process.env.SUPABASE_SERVICE_ROLE_KEY

const HAREM_SOCKET_URL =
  process.env.HAREM_SOCKET_URL ||
  'https://hrmsocketonly.haremaltin.com'

const PUBLISH_INTERVAL_MS =
  Number(process.env.PUBLISH_INTERVAL_MS || 2000)

const HEARTBEAT_INTERVAL_MS =
  Number(process.env.HEARTBEAT_INTERVAL_MS || 5000)

const MAX_SOURCE_AGE_MS =
  Number(process.env.MAX_SOURCE_AGE_MS || 30000)

const MAX_USD_SOURCE_AGE_MS =
  Number(process.env.MAX_USD_SOURCE_AGE_MS || 120000)

const DRY_RUN =
  process.env.DRY_RUN !== 'false'

const DISTRIBUTION_AUTHORIZED =
  process.env.HAREM_DISTRIBUTION_AUTHORIZED === 'true'

// ==========================================
// ORTAM KONTROLLERI
// ==========================================

function validateEnvironment() {
  if (
    !SUPABASE_URL ||
    !SUPABASE_SERVICE_ROLE_KEY
  ) {
    throw new Error(
      'Supabase ortam degiskenleri eksik.'
    )
  }

  const intervals = [
    PUBLISH_INTERVAL_MS,
    HEARTBEAT_INTERVAL_MS,
    MAX_SOURCE_AGE_MS,
    MAX_USD_SOURCE_AGE_MS,
  ]

  if (
    intervals.some(
      (value) =>
        !Number.isFinite(value) ||
        value < 1000
    )
  ) {
    throw new Error(
      'Zaman ayarlari gecersiz.'
    )
  }

  if (
    MAX_SOURCE_AGE_MS > 30000 ||
    MAX_USD_SOURCE_AGE_MS > 120000
  ) {
    throw new Error(
      'Guncellik sureleri SQL sinirlarini asiyor.'
    )
  }

  if (
    !DRY_RUN &&
    !DISTRIBUTION_AUTHORIZED
  ) {
    throw new Error(
      'Harem veri dagitim izni dogrulanmadi.'
    )
  }
}

validateEnvironment()

// ==========================================
// SUPABASE BAGLANTISI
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
        const timeout =
          AbortSignal.timeout(10000)

        const signal = options.signal
          ? AbortSignal.any([
              options.signal,
              timeout,
            ])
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

const ALLOWED_CODES = new Set([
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
  'ONS',
  'USDTRY',
])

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

// ==========================================
// SUNUCU DURUMU
// ==========================================

const latestPrices = new Map()

const publishedPrices = new Map()

let socket = null

let publishTimer = null

let heartbeatTimer = null

let reconnectTimer = null

let connected = false

let shuttingDown = false

let publishInProgress = false

let heartbeatInProgress = false

let activePublishTask = null

let activeHeartbeatTask = null

let connectionStatus = 'offline'

let lastReceivedAt = null

let lastPublishAt = null

let lastDryRunAt = null

let acceptedCount = 0

let rejectedCount = 0

let publishedCount = 0

let databaseErrorCount = 0

let supabaseHealthy = true

// ==========================================
// YARDIMCI FONKSIYONLAR
// ==========================================

function formatTime(timestamp) {
  if (!timestamp) {
    return '-'
  }

  return new Date(timestamp)
    .toLocaleTimeString('tr-TR', {
      timeZone: 'Europe/Istanbul',
    })
}

function toISO(timestamp) {
  return timestamp
    ? new Date(timestamp).toISOString()
    : null
}

function getMaxAge(code) {
  return code === 'USDTRY'
    ? MAX_USD_SOURCE_AGE_MS
    : MAX_SOURCE_AGE_MS
}

// ==========================================
// HAREM TARIH FORMATINI COZUMLE
// ==========================================

function parseSourceTime(value) {
  if (typeof value !== 'string') {
    return null
  }

  const match = value.match(
    /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/
  )

  if (!match) {
    return null
  }

  const [
    ,
    day,
    month,
    year,
    hour,
    minute,
    second,
  ] = match

  const timestamp = Date.parse(
    `${year}-${month}-${day}` +
    `T${hour}:${minute}:${second}+03:00`
  )

  if (!Number.isFinite(timestamp)) {
    return null
  }

  const localDate = new Date(
    timestamp + 3 * 60 * 60 * 1000
  )

  if (
    localDate.getUTCFullYear() !== Number(year) ||
    localDate.getUTCMonth() + 1 !== Number(month) ||
    localDate.getUTCDate() !== Number(day) ||
    localDate.getUTCHours() !== Number(hour) ||
    localDate.getUTCMinutes() !== Number(minute) ||
    localDate.getUTCSeconds() !== Number(second)
  ) {
    return null
  }

  return timestamp
}

// ==========================================
// FIYAT DOGRULAMA
// ==========================================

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

// ==========================================
// VERI GUNCELLIK KONTROLU
// ==========================================

function isFreshPrice(
  price,
  now = Date.now()
) {
  if (!price) {
    return false
  }

  const maxAge =
    getMaxAge(price.code)

  const sourceAge =
    now - price.sourceTimestamp

  const receivedAge =
    now - price.receivedTimestamp

  return (
    sourceAge >= -5000 &&
    sourceAge <= maxAge &&
    receivedAge >= 0 &&
    receivedAge <= maxAge
  )
}

// ==========================================
// FIYAT IMZASI
// ==========================================

function createPriceSignature(price) {
  return JSON.stringify([
    price.code,
    price.buy,
    price.sell,
    price.sourceTimestamp,
    price.raw_data.kapanis,
  ])
}

// ==========================================
// HAREM VERISINI ISLE
// ==========================================

function handlePriceChanged(payload) {
  if (
    shuttingDown ||
    !connected ||
    !payload?.data ||
    typeof payload.data !== 'object'
  ) {
    return
  }

  const now = Date.now()

  let hasValidUpdate = false

  for (const [code, item] of Object.entries(
    payload.data
  )) {
    if (!ALLOWED_CODES.has(code)) {
      continue
    }

    if (!item || typeof item !== 'object') {
      rejectedCount++

      continue
    }

    const buy = Number(item.alis)

    const sell = Number(item.satis)

    const sourceTimestamp =
      parseSourceTime(item.tarih)

    if (
      !isValidPrice(buy, sell) ||
      sourceTimestamp === null
    ) {
      rejectedCount++

      latestPrices.delete(code)

      continue
    }

    const sourceAge =
      now - sourceTimestamp

    if (
      sourceAge > getMaxAge(code) ||
      sourceAge < -5000
    ) {
      rejectedCount++

      continue
    }

    const previousPrice =
      latestPrices.get(code)

    if (
      previousPrice &&
      sourceTimestamp <
        previousPrice.sourceTimestamp
    ) {
      rejectedCount++

      continue
    }

    const closingPrice =
      Number(item.kapanis)

    const price = {
      code,
      buy,
      sell,

      sourceTimestamp,

      receivedTimestamp: now,

      source_time:
        new Date(sourceTimestamp)
          .toISOString(),

      received_at:
        new Date(now)
          .toISOString(),

      raw_data: {
        code,

        alis: buy,

        satis: sell,

        tarih: item.tarih,

        kapanis:
          Number.isFinite(closingPrice) &&
          closingPrice > 0
            ? closingPrice
            : null,
      },
    }

    price.signature =
      createPriceSignature(price)

    latestPrices.set(code, price)

    acceptedCount++

    hasValidUpdate = true
  }

  if (hasValidUpdate) {
    lastReceivedAt = now
  }
}

// ==========================================
// GUNCEL FIYATLARI AL
// ==========================================

function getFreshPrices() {
  if (!connected) {
    return []
  }

  const now = Date.now()

  return Array.from(
    latestPrices.values()
  ).filter((price) =>
    isFreshPrice(price, now)
  )
}

// ==========================================
// ZORUNLU URUN KONTROLU
// ==========================================

function getMissingCodes(prices) {
  const readyCodes = new Set(
    prices.map((price) => price.code)
  )

  return REQUIRED_CODES.filter(
    (code) => !readyCodes.has(code)
  )
}

// ==========================================
// DEGISEN FIYATLARI BELIRLE
// ==========================================

function getChangedPrices(prices) {
  return prices.filter((price) => {
    const previousSignature =
      publishedPrices.get(price.code)

    return (
      previousSignature !== price.signature
    )
  })
}

// ==========================================
// VERITABANI SATIRLARINI HAZIRLA
// ==========================================

function prepareDatabaseRows(prices) {
  return prices.map((price) => ({
    code: price.code,

    buy: price.buy,

    sell: price.sell,

    source_time: price.source_time,

    received_at: price.received_at,

    raw_data: price.raw_data,
  }))
}

// ==========================================
// AKTARILAN FIYATLARI ISARETLE
// ==========================================

function markPublished(prices) {
  for (const price of prices) {
    publishedPrices.set(
      price.code,
      price.signature
    )
  }
}

// ==========================================
// SUPABASE GUVENLI FIYAT AKTARIMI
// ==========================================

async function publishPrices() {
  if (
    shuttingDown ||
    !connected ||
    publishInProgress
  ) {
    return
  }

  publishInProgress = true

  try {
    const freshPrices =
      getFreshPrices()

    const missingCodes =
      getMissingCodes(freshPrices)

    if (missingCodes.length > 0) {
      console.warn(
        '[SERVER] Eksik veya eski urunler:',
        missingCodes.join(', ')
      )

      return
    }

    const changedPrices =
      getChangedPrices(freshPrices)

    if (changedPrices.length === 0) {
      console.log(
        '[SERVER] Yeni veri yok. Aktarim atlandi.'
      )

      return
    }

    const rows =
      prepareDatabaseRows(changedPrices)

    // ======================================
    // TEST MODU
    // ======================================

    if (DRY_RUN) {
      markPublished(changedPrices)

      lastDryRunAt = Date.now()

      console.log(
        '[DRY RUN]',
        rows.length,
        'degisen urun aktarima hazir.'
      )

      console.log(
        '[DRY RUN] Guncel urun:',
        freshPrices.length,
        '/ 13'
      )

      console.log(
        '[DRY RUN] Degismeyen urun:',
        freshPrices.length -
          changedPrices.length
      )

      console.table(
        rows.map((row) => ({
          Kod: row.code,

          Alis: row.buy,

          Satis: row.sell,

          KaynakZamani: formatTime(
            Date.parse(row.source_time)
          ),
        }))
      )

      console.log(
        '[DRY RUN] Veritabanina yazilmadi.'
      )

      return
    }

    // ======================================
    // GERCEK AKTARIM IZIN KONTROLU
    // ======================================

    if (!DISTRIBUTION_AUTHORIZED) {
      throw new Error(
        'Veri dagitim izni bulunmuyor.'
      )
    }

    if (
      shuttingDown ||
      !connected
    ) {
      return
    }

    // ======================================
    // SQL FONKSIYONUNA GONDER
    // ======================================

    const { data, error } =
      await supabase.rpc(
        'publish_harem_prices',
        {
          p_prices: rows,
        }
      )

    if (error) {
      throw error
    }

    const affectedCount =
      Number(data)

    if (
      !Number.isInteger(affectedCount) ||
      affectedCount < 0 ||
      affectedCount > rows.length
    ) {
      throw new Error(
        'Gecersiz aktarim sonucu.'
      )
    }

    if (affectedCount === rows.length) {
      markPublished(changedPrices)
    } else {
      // SQL tarafinda reddedilen veya zaten
      // kayitli olan satirlari dogrula.

      const { data: savedRows, error: readError } =
        await supabase
          .from('harem_live_prices')
          .select(
            'code,buy,sell,source_time,raw_data'
          )
          .in(
            'code',
            changedPrices.map(
              (price) => price.code
            )
          )

      if (readError) {
        throw readError
      }

      const savedMap = new Map(
        (savedRows || []).map(
          (row) => [row.code, row]
        )
      )

      for (const price of changedPrices) {
        const saved =
          savedMap.get(price.code)

        if (!saved) {
          continue
        }

        const savedTimestamp =
          Date.parse(saved.source_time)

        const samePrice =
          savedTimestamp ===
            price.sourceTimestamp &&
          Number(saved.buy) === price.buy &&
          Number(saved.sell) === price.sell &&
          (saved.raw_data?.kapanis ?? null) ===
            price.raw_data.kapanis

        if (
          samePrice ||
          savedTimestamp >
            price.sourceTimestamp
        ) {
          publishedPrices.set(
            price.code,
            price.signature
          )
        }
      }
    }

    publishedCount += affectedCount

    if (affectedCount > 0) {
      lastPublishAt = Date.now()
    }

    supabaseHealthy = true

    console.log(
      '[SUPABASE]',
      affectedCount,
      '/',
      rows.length,
      'urun guncellendi.'
    )

  } catch (error) {
    databaseErrorCount++

    supabaseHealthy = false

    console.error(
      '[SUPABASE] Aktarim hatasi:',
      error?.message || 'Bilinmeyen hata'
    )

    console.log(
      '[SERVER] Sonraki aktarimda tekrar denenecek.'
    )

  } finally {
    publishInProgress = false
  }
}

// ==========================================
// MERKEZI SUNUCU DURUMU
// ==========================================

async function publishHeartbeat(
  forceOffline = false
) {
  if (
    heartbeatInProgress ||
    (shuttingDown && !forceOffline)
  ) {
    return
  }

  heartbeatInProgress = true

  try {
    const freshPrices =
      forceOffline
        ? []
        : getFreshPrices()

    const missingCodes =
      getMissingCodes(freshPrices)

    const feedReady =
      !forceOffline &&
      connected &&
      missingCodes.length === 0 &&
      supabaseHealthy

    let status = connectionStatus

    if (forceOffline) {
      status = 'offline'
    } else if (!supabaseHealthy) {
      status = 'error'
    } else if (
      connected &&
      !feedReady
    ) {
      status = 'connecting'
    }

    const heartbeat = {
      id: 1,

      connected: feedReady,

      status,

      last_data_at:
        toISO(lastReceivedAt),

      last_publish_at:
        toISO(lastPublishAt),

      heartbeat_at:
        new Date().toISOString(),

      product_count:
        freshPrices.length,

      accepted_count:
        acceptedCount,

      rejected_count:
        rejectedCount,
    }

    if (DRY_RUN) {
      console.log(
        '=========================================='
      )

      console.log(
        '[HEARTBEAT] TEST MODU'
      )

      console.log(
        '[HEARTBEAT] Harem:',
        connected ? 'AKTIF' : 'PASIF'
      )

      console.log(
        '[HEARTBEAT] Veri hazir:',
        feedReady ? 'EVET' : 'HAYIR'
      )

      console.log(
        '[HEARTBEAT] Urun:',
        freshPrices.length,
        '/ 13'
      )

      console.log(
        '[HEARTBEAT] Kabul edilen:',
        acceptedCount
      )

      console.log(
        '[HEARTBEAT] Reddedilen:',
        rejectedCount
      )

      console.log(
        '[HEARTBEAT] Son veri:',
        formatTime(lastReceivedAt)
      )

      console.log(
        '[HEARTBEAT] Son test aktarimi:',
        formatTime(lastDryRunAt)
      )

      console.log(
        '[HEARTBEAT] Gercek aktarim:',
        publishedCount
      )

      console.log(
        '[HEARTBEAT] Veritabanina yazilmadi.'
      )

      console.log(
        '=========================================='
      )

      return
    }

    if (!DISTRIBUTION_AUTHORIZED) {
      return
    }

    const { error } =
      await supabase
        .from('harem_feed_status')
        .upsert(
          heartbeat,
          {
            onConflict: 'id',
          }
        )

    if (error) {
      throw error
    }

    supabaseHealthy = true

    console.log(
      '[HEARTBEAT] Durum:',
      heartbeat.status,
      '| Urun:',
      heartbeat.product_count,
      '| Aktarilan:',
      publishedCount,
      '| DB hata:',
      databaseErrorCount
    )

  } catch (error) {
    databaseErrorCount++

    supabaseHealthy = false

    console.error(
      '[HEARTBEAT] Hata:',
      error?.message || 'Bilinmeyen hata'
    )

  } finally {
    heartbeatInProgress = false
  }
}

// ==========================================
// GOREV CALISTIRICILARI
// ==========================================

function runPublishTask() {
  if (
    activePublishTask ||
    shuttingDown
  ) {
    return
  }

  activePublishTask =
    publishPrices().finally(() => {
      activePublishTask = null
    })
}

function runHeartbeatTask() {
  if (
    activeHeartbeatTask ||
    shuttingDown
  ) {
    return
  }

  activeHeartbeatTask =
    publishHeartbeat().finally(() => {
      activeHeartbeatTask = null
    })
}

// ==========================================
// SUPABASE BAGLANTI TESTI
// ==========================================

async function testSupabaseConnection() {
  const pricesResult =
    await supabase
      .from('harem_live_prices')
      .select('code')
      .limit(1)

  if (pricesResult.error) {
    throw new Error(
      'Fiyat tablosu: ' +
      (
        pricesResult.error.message ||
        pricesResult.statusText ||
        'Baglanti hatasi'
      )
    )
  }

  console.log(
    '[SUPABASE] Fiyat tablosu: BASARILI'
  )

  const statusResult =
    await supabase
      .from('harem_feed_status')
      .select('id,status')
      .eq('id', 1)
      .single()

  if (statusResult.error) {
    throw new Error(
      'Durum tablosu: ' +
      (
        statusResult.error.message ||
        statusResult.statusText ||
        'Baglanti hatasi'
      )
    )
  }

  console.log(
    '[SUPABASE] Durum tablosu: BASARILI'
  )

  const rpcResult =
    await supabase.rpc(
      'publish_harem_prices',
      {
        p_prices: [],
      }
    )

  if (rpcResult.error) {
    throw new Error(
      'SQL fonksiyonu: ' +
      (
        rpcResult.error.message ||
        rpcResult.statusText ||
        'Baglanti hatasi'
      )
    )
  }

  if (rpcResult.data !== 0) {
    throw new Error(
      'Bos aktarim sonucu gecersiz.'
    )
  }

  console.log(
    '[SUPABASE] SQL fonksiyonu: BASARILI'
  )

  console.log(
    '[SUPABASE] Bos aktarim testi: 0 kayit'
  )

  supabaseHealthy = true
}

// ==========================================
// HAREM SOCKET BAGLANTISI
// ==========================================

function connectHarem() {
  connectionStatus = 'connecting'

  socket = io(HAREM_SOCKET_URL, {
    path: '/socket.io/',

    transports: ['websocket'],

    reconnection: true,

    reconnectionAttempts: Infinity,

    reconnectionDelay: 2000,

    reconnectionDelayMax: 30000,

    randomizationFactor: 0.5,

    timeout: 10000,

    autoConnect: false,
  })

  socket.on('connect', () => {
    if (shuttingDown) {
      return
    }

    connected = true

    connectionStatus = 'connected'

    latestPrices.clear()

    publishedPrices.clear()

    lastReceivedAt = null

    console.log(
      '[HAREM] Baglanti basarili.'
    )

    runHeartbeatTask()
  })

  socket.on(
    'price_changed',
    handlePriceChanged
  )

  socket.on('disconnect', (reason) => {
    connected = false

    connectionStatus = 'offline'

    latestPrices.clear()

    publishedPrices.clear()

    lastReceivedAt = null

    console.warn(
      '[HAREM] Baglanti kesildi:',
      reason
    )

    runHeartbeatTask()

    if (
      reason === 'io server disconnect' &&
      !shuttingDown
    ) {
      clearTimeout(reconnectTimer)

      reconnectTimer = setTimeout(() => {
        if (
          !shuttingDown &&
          socket &&
          !socket.connected
        ) {
          connectionStatus = 'reconnecting'

          socket.connect()
        }
      }, 5000)
    }
  })

  socket.on('connect_error', (error) => {
    connected = false

    connectionStatus = 'error'

    latestPrices.clear()

    publishedPrices.clear()

    lastReceivedAt = null

    console.error(
      '[HAREM] Baglanti hatasi:',
      error.message
    )

    runHeartbeatTask()
  })

  socket.io.on(
    'reconnect_attempt',
    (attempt) => {
      connectionStatus = 'reconnecting'

      console.log(
        '[HAREM] Yeniden baglaniliyor:',
        attempt
      )

      runHeartbeatTask()
    }
  )

  socket.io.on('reconnect', () => {
    console.log(
      '[HAREM] Yeniden baglanti basarili.'
    )
  })

  socket.connect()
}

// ==========================================
// SUNUCUYU BASLAT
// ==========================================

async function startServer() {
  console.log(
    '=========================================='
  )

  console.log(
    'UZEL KUYUMCULUK MERKEZI PIYASA SUNUCUSU'
  )

  console.log(
    '=========================================='
  )

  console.log(
    '[SERVER] Test modu:',
    DRY_RUN
  )

  console.log(
    '[SERVER] Dagitim izni:',
    DISTRIBUTION_AUTHORIZED
  )

  console.log(
    '[SERVER] Aktarim araligi:',
    PUBLISH_INTERVAL_MS,
    'ms'
  )

  console.log(
    '[SERVER] Heartbeat araligi:',
    HEARTBEAT_INTERVAL_MS,
    'ms'
  )

  await testSupabaseConnection()

  if (shuttingDown) {
    return
  }

  connectHarem()

  publishTimer = setInterval(
    runPublishTask,
    PUBLISH_INTERVAL_MS
  )

  heartbeatTimer = setInterval(
    runHeartbeatTask,
    HEARTBEAT_INTERVAL_MS
  )

  console.log(
    '[SERVER] Merkezi sunucu baslatildi.'
  )
}

// ==========================================
// GUVENLI KAPATMA
// ==========================================

async function shutdown(signal) {
  if (shuttingDown) {
    return
  }

  shuttingDown = true

  connected = false

  connectionStatus = 'offline'

  console.log(
    '[SERVER] Kapatiliyor:',
    signal
  )

  if (publishTimer) {
    clearInterval(publishTimer)

    publishTimer = null
  }

  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)

    heartbeatTimer = null
  }

  if (reconnectTimer) {
    clearTimeout(reconnectTimer)

    reconnectTimer = null
  }

  if (socket) {
    socket.removeAllListeners()

    socket.io.removeAllListeners()

    socket.disconnect()

    socket = null
  }

  await Promise.allSettled(
    [
      activePublishTask,
      activeHeartbeatTask,
    ].filter(Boolean)
  )

  await publishHeartbeat(true)

  latestPrices.clear()

  publishedPrices.clear()

  console.log(
    '[SERVER] Guvenli sekilde kapatildi.'
  )

  process.exitCode = 0
}

process.on('SIGINT', () => {
  shutdown('SIGINT').catch((error) => {
    console.error(
      '[SERVER] Kapatma hatasi:',
      error.message
    )

    process.exitCode = 1
  })
})

process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch((error) => {
    console.error(
      '[SERVER] Kapatma hatasi:',
      error.message
    )

    process.exitCode = 1
  })
})

// ==========================================
// BASLANGIC
// ==========================================

startServer().catch((error) => {
  console.error(
    '[SERVER] Baslatma hatasi:',
    error?.message || 'Bilinmeyen hata'
  )

  process.exitCode = 1
})
