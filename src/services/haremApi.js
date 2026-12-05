
import { io } from 'socket.io-client'

const HAREM_SOCKET_URL =
  'https://hrmsocketonly.haremaltin.com'

const MAX_SOURCE_AGE = 30000
const MAX_WEEKEND_AGE = 72 * 60 * 60 * 1000
const MAX_FUTURE_TOLERANCE = 5000

let socket = null
let latestPrices = {}
let lastUpdateTime = null

export const HAREM_PRODUCT_CODES = {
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

const allowedCodes = new Set(
  Object.values(HAREM_PRODUCT_CODES)
)

// ==========================================
// TURKIYE SAATI VE HAFTA SONU
// ==========================================

const TURKEY_OFFSET = 3 * 60 * 60 * 1000

const getTurkeyDate = (timestamp) => {
  return new Date(timestamp + TURKEY_OFFSET)
}

export const isHaremWeekend = (
  timestamp = Date.now()
) => {
  const day =
    getTurkeyDate(timestamp).getUTCDay()

  return day === 0 || day === 6
}

const getWeekendStart = (timestamp) => {
  const date = getTurkeyDate(timestamp)

  const day = date.getUTCDay()

  const daysSinceFriday =
    (day + 7 - 5) % 7

  date.setUTCDate(
    date.getUTCDate() - daysSinceFriday
  )

  date.setUTCHours(0, 0, 0, 0)

  return date.getTime() - TURKEY_OFFSET
}

// ==========================================
// TARIH KONTROLU
// ==========================================

const parseSourceTime = (value) => {
  if (typeof value !== 'string') {
    return null
  }

  const match = value.match(
    /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2})$/
  )

  if (!match) return null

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
    `${year}-${month}-${day}T${hour}:${minute}:${second}+03:00`
  )

  if (!Number.isFinite(timestamp)) {
    return null
  }

  const date = getTurkeyDate(timestamp)

  if (
    date.getUTCFullYear() !== Number(year) ||
    date.getUTCMonth() + 1 !== Number(month) ||
    date.getUTCDate() !== Number(day) ||
    date.getUTCHours() !== Number(hour) ||
    date.getUTCMinutes() !== Number(minute) ||
    date.getUTCSeconds() !== Number(second)
  ) {
    return null
  }

  return timestamp
}

// ==========================================
// KAYNAK GUNCELLIK KONTROLU
// ==========================================

export const isHaremSourceTimeValid = (
  sourceTimestamp,
  now = Date.now()
) => {
  if (
    !Number.isFinite(sourceTimestamp) ||
    !Number.isFinite(now)
  ) {
    return false
  }

  const age = now - sourceTimestamp

  if (age < -MAX_FUTURE_TOLERANCE) {
    return false
  }

  // Hafta ici mevcut guvenlik kurali.
  if (!isHaremWeekend(now)) {
    return age <= MAX_SOURCE_AGE
  }

  // Hafta sonu yalnizca ilgili cuma,
  // cumartesi ve pazar verileri kabul edilir.
  const weekendStart =
    getWeekendStart(now)

  return (
    age <= MAX_WEEKEND_AGE &&
    sourceTimestamp >= weekendStart
  )
}

// ==========================================
// FIYAT KONTROLLERI
// ==========================================

const isValidPrice = (buy, sell) => {
  return (
    Number.isFinite(buy) &&
    Number.isFinite(sell) &&
    buy > 0 &&
    sell > 0 &&
    buy < 1000000000 &&
    sell < 1000000000 &&
    sell >= buy
  )
}

const resetPriceCache = () => {
  latestPrices = {}
  lastUpdateTime = null
}

// ==========================================
// HAREM BAGLANTISI
// ==========================================

export const connectHaremSocket = ({
  onPrices,
  onStatus,
  onError,
} = {}) => {
  if (socket) {
    disconnectHaremSocket()
  }

  resetPriceCache()

  onStatus?.('connecting')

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

  // ========================================
  // BAGLANTI BASARILI
  // ========================================

  socket.on('connect', () => {
    resetPriceCache()

    console.log(
      '[HAREM] Bağlantı başarılı'
    )

    console.log(
      '[HAREM] Fiyat modu:',
      isHaremWeekend()
        ? 'Hafta sonu referans fiyatları'
        : 'Canlı piyasa'
    )

    onStatus?.('connected')

    onPrices?.({})
  })

  // ========================================
  // FIYAT VERILERI
  // ========================================

  socket.on('price_changed', (payload) => {
    if (
      !payload?.data ||
      typeof payload.data !== 'object'
    ) {
      return
    }

    const now = Date.now()

    const nextPrices = {
      ...latestPrices,
    }

    let cacheChanged = false
    let acceptedCount = 0

    Object.entries(payload.data).forEach(
      ([code, item]) => {
        if (!allowedCodes.has(code)) {
          return
        }

        if (
          !item ||
          typeof item !== 'object'
        ) {
          return
        }

        const sourceTimestamp =
          parseSourceTime(item.tarih)

        if (sourceTimestamp === null) {
          return
        }

        const previousPrice =
          nextPrices[code]

        // Eski paket yeni fiyatin
        // ustune yazamaz.
        if (
          previousPrice &&
          sourceTimestamp <
            previousPrice.sourceTimestamp
        ) {
          return
        }

        // Kaynak zamani guvenlik kontrolu.
        if (
          !isHaremSourceTimeValid(
            sourceTimestamp,
            now
          )
        ) {
          return
        }

        const buy = Number(item.alis)

        const sell = Number(item.satis)

        // Gecersiz fiyatlari kaldir.
        if (!isValidPrice(buy, sell)) {
          console.warn(
            '[HAREM] Geçersiz fiyat:',
            code
          )

          if (nextPrices[code]) {
            delete nextPrices[code]

            cacheChanged = true
          }

          return
        }

        nextPrices[code] = {
          code,

          buy,

          sell,

          sourceTime: item.tarih,

          sourceTimestamp,

          receivedAt: now,

          isWeekendReference:
            isHaremWeekend(now),

          raw: item,
        }

        cacheChanged = true

        acceptedCount++
      }
    )

    if (!cacheChanged) {
      return
    }

    latestPrices = nextPrices

    if (acceptedCount > 0) {
      lastUpdateTime = now
    }

    onPrices?.({
      ...latestPrices,
    })
  })

  // ========================================
  // BAGLANTI KESINTISI
  // ========================================

  socket.on('disconnect', (reason) => {
    resetPriceCache()

    console.warn(
      '[HAREM] Bağlantı kesildi:',
      reason
    )

    onStatus?.('disconnected')

    onPrices?.({})
  })

  // ========================================
  // BAGLANTI HATASI
  // ========================================

  socket.on('connect_error', (error) => {
    resetPriceCache()

    console.error(
      '[HAREM] Bağlantı hatası:',
      error.message
    )

    onStatus?.('error')

    onError?.(error)
  })

  // ========================================
  // YENIDEN BAGLANMA
  // ========================================

  socket.io.on(
    'reconnect_attempt',
    (attempt) => {
      resetPriceCache()

      console.log(
        '[HAREM] Yeniden bağlanılıyor:',
        attempt
      )

      onStatus?.('reconnecting')
    }
  )

  socket.io.on('reconnect', () => {
    console.log(
      '[HAREM] Yeniden bağlantı başarılı'
    )
  })

  socket.io.on('reconnect_failed', () => {
    resetPriceCache()

    console.error(
      '[HAREM] Yeniden bağlantı başarısız'
    )

    onStatus?.('error')
  })

  socket.connect()

  return socket
}

// ==========================================
// VERI OKUMA FONKSIYONLARI
// ==========================================

export const getHaremPrices = () => {
  return { ...latestPrices }
}

export const getHaremProduct = (
  productKey
) => {
  const code =
    HAREM_PRODUCT_CODES[productKey]

  if (!code) return null

  return latestPrices[code] || null
}

export const getHaremLastUpdateTime = () => {
  return lastUpdateTime
}

export const isHaremConnected = () => {
  return socket?.connected === true
}

// ==========================================
// BAGLANTIYI KAPAT
// ==========================================

export const disconnectHaremSocket = () => {
  if (socket) {
    socket.removeAllListeners()

    socket.io.removeAllListeners()

    socket.disconnect()

    socket = null
  }

  resetPriceCache()
}
