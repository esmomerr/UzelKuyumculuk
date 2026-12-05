
import { io } from 'socket.io-client'

const HAREM_SOCKET_URL =
  'https://hrmsocketonly.haremaltin.com'

const MAX_SOURCE_AGE = 30000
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

// Yalnizca kullandigimiz urunleri isle.
const allowedCodes = new Set(
  Object.values(HAREM_PRODUCT_CODES)
)

// ==========================================
// TARIH VE FIYAT KONTROLLERI
// ==========================================

const parseSourceTime = (value) => {
  if (typeof value !== 'string') return null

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

  return Number.isFinite(timestamp)
    ? timestamp
    : null
}

const isValidPrice = (buy, sell) => {
  return (
    Number.isFinite(buy) &&
    Number.isFinite(sell) &&
    buy > 0 &&
    sell > 0 &&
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

    onStatus?.('connected')
    onPrices?.({})
  })

  // ========================================
  // CANLI FIYATLAR
  // ========================================

  socket.on('price_changed', (payload) => {
    if (
      !payload?.data ||
      typeof payload.data !== 'object'
    ) {
      return
    }

    const now = Date.now()
    const updatedPrices = {}

    Object.entries(payload.data).forEach(
      ([code, item]) => {
        // Kullanilmayan urunleri sessizce atla.
        if (!allowedCodes.has(code)) return

        if (
          !item ||
          typeof item !== 'object'
        ) {
          return
        }

        const buy = Number(item.alis)
        const sell = Number(item.satis)

        // Gecersiz fiyat kontrolu.
        if (!isValidPrice(buy, sell)) {
          console.warn(
            '[HAREM] Geçersiz fiyat:',
            code
          )

          return
        }

        const sourceTimestamp =
          parseSourceTime(item.tarih)

        // Tarihi olmayan veri kabul edilmez.
        if (sourceTimestamp === null) {
          return
        }

        const sourceAge =
          now - sourceTimestamp

        // Eski tarihli veri kontrolu.
        if (sourceAge > MAX_SOURCE_AGE) {
          return
        }

        // Gelecek tarihli veri kontrolu.
        if (
          sourceAge < -MAX_FUTURE_TOLERANCE
        ) {
          return
        }

        const previousPrice =
          latestPrices[code]

        // Eski paket yeni fiyatin ustune yazamaz.
        if (
          previousPrice &&
          sourceTimestamp <
            previousPrice.sourceTimestamp
        ) {
          return
        }

        updatedPrices[code] = {
          code,
          buy,
          sell,

          sourceTime: item.tarih,
          sourceTimestamp,

          receivedAt: now,

          raw: item,
        }
      }
    )

    if (
      Object.keys(updatedPrices).length === 0
    ) {
      return
    }

    latestPrices = {
      ...latestPrices,
      ...updatedPrices,
    }

    lastUpdateTime = now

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

    // Sunucu tarafindan baglanti kesildiyse
    // Socket.IO otomatik baglanmayabilir.
    // Sunucu kararini zorlamadan bekle.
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
