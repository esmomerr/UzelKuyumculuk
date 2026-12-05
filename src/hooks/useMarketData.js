
import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'

import {
  connectHaremSocket,
  disconnectHaremSocket,
} from '../services/haremApi'

import {
  subscribeCentralMarket,
  getCentralMarketSnapshot,
} from '../services/centralMarketApi'

import {
  calculateMarketPrices,
} from '../services/priceEngine'

import {
  isFresh,
  getMaxAge,
} from '../services/centralMarketSafety'

// ==========================================
// FIYAT KAYNAGI AYARLARI
// ==========================================

const MARKET_SOURCE = String(
  import.meta.env.VITE_MARKET_SOURCE ||
  'direct'
).trim().toLowerCase()

const USE_CENTRAL =
  MARKET_SOURCE === 'central'

const VALID_SOURCE =
  MARKET_SOURCE === 'central' ||
  MARKET_SOURCE === 'direct'

const CHECK_INTERVAL = 1000

const DISCONNECT_DELAY = 500

// ==========================================
// DOGRUDAN HAREM BAGLANTISI
// ==========================================

const directSubscribers = new Set()

let directConnectionStarted = false

let directDisconnectTimer = null

let directGeneration = 0

function createDirectState() {
  return {
    prices: {},
    status: 'connecting',
    error: null,
    lastUpdateTime: null,
    refreshKey: 0,
  }
}

let directState =
  createDirectState()

function updateDirectState(updates) {
  directState = {
    ...directState,
    ...updates,
  }

  for (const listener of directSubscribers) {
    listener()
  }
}

function startDirectConnection() {
  if (directConnectionStarted) {
    return
  }

  directConnectionStarted = true

  const generation =
    ++directGeneration

  updateDirectState(
    createDirectState()
  )

  try {
    connectHaremSocket({
      onStatus: (status) => {
        if (
          generation !== directGeneration
        ) {
          return
        }

        const disconnected = [
          'connecting',
          'disconnected',
          'reconnecting',
          'error',
        ].includes(status)

        updateDirectState({
          status,

          ...(disconnected
            ? {
                prices: {},
                lastUpdateTime: null,
              }
            : {}),

          error:
            status === 'error' ||
            status === 'disconnected'
              ? 'Harem veri bağlantısı kesildi.'
              : null,
        })
      },

      onPrices: (prices) => {
        if (
          generation !== directGeneration
        ) {
          return
        }

        if (
          !prices ||
          Object.keys(prices).length === 0
        ) {
          return
        }

        updateDirectState({
          prices,

          status: 'connected',

          error: null,

          lastUpdateTime: Date.now(),

          refreshKey:
            directState.refreshKey + 1,
        })
      },

      onError: (error) => {
        if (
          generation !== directGeneration
        ) {
          return
        }

        updateDirectState({
          prices: {},

          status: 'error',

          error:
            error?.message ||
            'Harem verileri alınamadı.',
        })
      },
    })

  } catch (error) {
    updateDirectState({
      prices: {},

      status: 'error',

      error:
        error?.message ||
        'Harem bağlantısı kurulamadı.',
    })
  }
}

function subscribeDirectMarket(listener) {
  if (directDisconnectTimer) {
    clearTimeout(directDisconnectTimer)

    directDisconnectTimer = null
  }

  directSubscribers.add(listener)

  startDirectConnection()

  return () => {
    directSubscribers.delete(listener)

    if (directSubscribers.size === 0) {
      directDisconnectTimer = setTimeout(
        () => {
          if (
            directSubscribers.size !== 0
          ) {
            return
          }

          directGeneration++

          disconnectHaremSocket()

          directConnectionStarted = false

          directDisconnectTimer = null

          directState =
            createDirectState()
        },

        DISCONNECT_DELAY
      )
    }
  }
}

function getDirectSnapshot() {
  return directState
}

// ==========================================
// GECERSIZ KAYNAK KORUMASI
// ==========================================

const invalidSourceState = {
  prices: {},

  status: 'error',

  error:
    'VITE_MARKET_SOURCE ayarı geçersiz.',

  lastUpdateTime: null,

  isLive: false,
}

function subscribeInvalidSource() {
  return () => {}
}

function getInvalidSourceSnapshot() {
  return invalidSourceState
}

// ==========================================
// AKTIF FIYAT KAYNAGI
// ==========================================

const subscribeMarket =
  !VALID_SOURCE
    ? subscribeInvalidSource
    : USE_CENTRAL
      ? subscribeCentralMarket
      : subscribeDirectMarket

const getMarketSnapshot =
  !VALID_SOURCE
    ? getInvalidSourceSnapshot
    : USE_CENTRAL
      ? getCentralMarketSnapshot
      : getDirectSnapshot

// ==========================================
// KAYNAK ZAMANI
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
// FIYAT GUNCELLIK KONTROLU
// ==========================================

function isFreshProduct(
  code,
  product,
  now
) {
  if (!product) {
    return false
  }

  const sourceTimestamp =
    Number.isFinite(product.sourceTimestamp)
      ? product.sourceTimestamp
      : parseSourceTime(
          product.sourceTime
        )

  const maxAge =
    getMaxAge(code)

  if (
    !Number.isFinite(product.buy) ||
    !Number.isFinite(product.sell) ||
    product.buy <= 0 ||
    product.sell <= 0 ||
    product.sell < product.buy
  ) {
    return false
  }

  const sourceFresh = isFresh(
    sourceTimestamp,
    maxAge,
    now
  )

  const receivedFresh = isFresh(
    product.receivedAt,
    maxAge,
    now
  )

  const updatedFresh =
    !USE_CENTRAL ||
    isFresh(
      product.updatedAt,
      maxAge,
      now
    )

  return (
    sourceFresh &&
    receivedFresh &&
    updatedFresh
  )
}

// ==========================================
// SAYI FORMATLAMA
// ==========================================

const numberFormatter =
  new Intl.NumberFormat('tr-TR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  })

function formatNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === '' ||
    !Number.isFinite(Number(value))
  ) {
    return 'Yükleniyor...'
  }

  return numberFormatter.format(
    Number(value)
  )
}

function formatChange(value) {
  if (!Number.isFinite(value)) {
    return '-'
  }

  return (
    `${value > 0 ? '+' : ''}` +
    `${value.toFixed(2)}%`
  )
}

// ==========================================
// DEGISIM RENKLERI
// ==========================================

function getChangeStyles(value) {
  if (!Number.isFinite(value)) {
    return {
      color: '#facc15',

      background:
        'rgba(250, 204, 21, 0.15)',
    }
  }

  if (value > 0) {
    return {
      color: '#4ade80',

      background:
        'rgba(34, 197, 94, 0.15)',
    }
  }

  if (value < 0) {
    return {
      color: '#f87171',

      background:
        'rgba(248, 113, 113, 0.15)',
    }
  }

  return {
    color: '#cbd5e1',

    background:
      'rgba(203, 213, 225, 0.15)',
  }
}

// ==========================================
// GUNLUK DEGISIM
// ==========================================

function getDailyChange(product) {
  if (!product) {
    return null
  }

  const currentPrice =
    Number(product.sell)

  const closingPrice =
    Number(product.raw?.kapanis)

  if (
    !Number.isFinite(currentPrice) ||
    !Number.isFinite(closingPrice) ||
    currentPrice <= 0 ||
    closingPrice <= 0
  ) {
    return null
  }

  return (
    (
      currentPrice - closingPrice
    ) / closingPrice
  ) * 100
}

const CHANGE_SOURCES = {
  gramAltin: 'KULCEALTIN',

  ayar22: 'AYAR22',

  yeniCeyrek: 'CEYREK_YENI',

  eskiCeyrek: 'CEYREK_ESKI',

  yeniYarim: 'YARIM_YENI',

  eskiYarim: 'YARIM_ESKI',

  yeniTam: 'TEK_YENI',

  eskiTam: 'TEK_ESKI',

  ataAltin: 'ATA_YENI',

  hurda8: 'ALTIN',

  hurda14: 'ALTIN',

  hurda18: 'ALTIN',

  hurda22: 'ALTIN',
}

// ==========================================
// HAFTA SONU KONTROLU
// ==========================================

const weekdayFormatter =
  new Intl.DateTimeFormat('en-US', {
    weekday: 'short',

    timeZone: 'Europe/Istanbul',
  })

function getIsWeekend(timestamp) {
  const day = weekdayFormatter.format(
    new Date(timestamp)
  )

  return (
    day === 'Sat' ||
    day === 'Sun'
  )
}

// ==========================================
// SON GUNCELLEME ZAMANI
// ==========================================

function formatUpdateTime(timestamp) {
  if (!Number.isFinite(timestamp)) {
    return '-'
  }

  return new Date(timestamp)
    .toLocaleTimeString('tr-TR', {
      timeZone: 'Europe/Istanbul',
    })
}

// ==========================================
// USE MARKET DATA
// ==========================================

function useMarketData(adminSettings = {}) {
  const marketSnapshot =
    useSyncExternalStore(
      subscribeMarket,
      getMarketSnapshot
    )

  const [now, setNow] =
    useState(Date.now())

  const [internetOnline, setInternetOnline] =
    useState(
      typeof navigator === 'undefined'
        ? true
        : navigator.onLine
    )

  // ========================================
  // ZAMAN VE INTERNET TAKIBI
  // ========================================

  useEffect(() => {
    const updateTime = () => {
      setNow(Date.now())
    }

    const handleOffline = () => {
      setInternetOnline(false)

      updateTime()
    }

    const handleOnline = () => {
      setInternetOnline(true)

      updateTime()
    }

    const timer = setInterval(
      updateTime,
      CHECK_INTERVAL
    )

    window.addEventListener(
      'offline',
      handleOffline
    )

    window.addEventListener(
      'online',
      handleOnline
    )

    window.addEventListener(
      'focus',
      updateTime
    )

    document.addEventListener(
      'visibilitychange',
      updateTime
    )

    return () => {
      clearInterval(timer)

      window.removeEventListener(
        'offline',
        handleOffline
      )

      window.removeEventListener(
        'online',
        handleOnline
      )

      window.removeEventListener(
        'focus',
        updateTime
      )

      document.removeEventListener(
        'visibilitychange',
        updateTime
      )
    }
  }, [])

  // ========================================
  // AKTIF BAGLANTI DURUMU
  // ========================================

  const sourceConnected =
    VALID_SOURCE &&
    (
      USE_CENTRAL
        ? marketSnapshot.isLive === true
        : marketSnapshot.status === 'connected'
    )

  const isWeekend =
    getIsWeekend(now)

  // ========================================
  // GUNCEL REFERANS FIYATLARI
  // ========================================

  const freshPrices = useMemo(() => {
    if (
      !internetOnline ||
      !sourceConnected
    ) {
      return {}
    }

    const currentTime =
      Math.max(
        now,
        Date.now()
      )

    if (USE_CENTRAL) {
      const heartbeatFresh = isFresh(
        marketSnapshot.lastHeartbeat,
        15000,
        currentTime
      )

      const publishFresh = isFresh(
        marketSnapshot.lastPublishTime,
        30000,
        currentTime
      )

      const dataFresh = isFresh(
        marketSnapshot.lastUpdateTime,
        30000,
        currentTime
      )

      if (
        !heartbeatFresh ||
        !publishFresh ||
        !dataFresh
      ) {
        return {}
      }
    }

    return Object.fromEntries(
      Object.entries(
        marketSnapshot.prices || {}
      ).filter(
        ([code, product]) =>
          isFreshProduct(
            code,
            product,
            currentTime
          )
      )
    )

  }, [
    marketSnapshot,
    sourceConnected,
    internetOnline,
    now,
  ])

  // ========================================
  // MAGAZAYA OZEL FIYAT HESAPLAMA
  // ========================================

  const calculatedMarketData =
    useMemo(() => {
      return calculateMarketPrices(
        freshPrices,
        adminSettings
      )

    }, [
      freshPrices,
      adminSettings,
    ])

  const allProductsReady =
    calculatedMarketData.length > 0 &&
    calculatedMarketData.every(
      (product) => product.isReady
    )

  // Merkezi sistemde zorunlu fiyatlardan
  // biri eksikse tum fiyatlari gizle.

  const hideAllPrices =
    !internetOnline ||
    !sourceConnected ||
    (
      USE_CENTRAL &&
      !allProductsReady
    )

  const visiblePrices =
    useMemo(() => {
      return hideAllPrices
        ? {}
        : freshPrices

    }, [
      hideAllPrices,
      freshPrices,
    ])

  const marketData =
    useMemo(() => {
      const products =
        hideAllPrices
          ? calculateMarketPrices(
              {},
              adminSettings
            )
          : calculatedMarketData

      return products.map(
        (product) => {
          const source =
            visiblePrices[
              CHANGE_SOURCES[product.key]
            ]

          const changeValue =
            getDailyChange(source)

          return {
            ...product,

            change:
              formatChange(changeValue),

            changeValue,
          }
        }
      )

    }, [
      hideAllPrices,
      calculatedMarketData,
      adminSettings,
      visiblePrices,
    ])

  // ========================================
  // ONS VE DOLAR VERILERI
  // ========================================

  const ounce =
    visiblePrices.ONS

  const usdTry =
    visiblePrices.USDTRY

  const goldData =
    useMemo(() => {
      if (!ounce) {
        return null
      }

      return {
        ...ounce.raw,

        price: ounce.sell,

        symbol: 'XAU',

        clientFetchedAt:
          ounce.receivedAt,
      }

    }, [ounce])

  const usdTryData =
    useMemo(() => {
      if (!usdTry) {
        return null
      }

      return {
        rates: {
          TRY: usdTry.sell,
        },

        clientFetchedAt:
          usdTry.receivedAt,
      }

    }, [usdTry])

  const dailyBasePrice =
    Number(ounce?.raw?.kapanis) > 0
      ? Number(ounce.raw.kapanis)
      : null

  // ========================================
  // PIYASA DURUMU
  // ========================================

  const isLive =
    internetOnline &&
    sourceConnected &&
    allProductsReady &&
    !isWeekend

  const loading =
    internetOnline &&
    marketSnapshot.status === 'connecting'

  let statusText = 'Canlı'

  let statusType = 'live'

  let error =
    marketSnapshot.error || null

  let connectionStatus =
    sourceConnected
      ? 'connected'
      : marketSnapshot.status

  if (!VALID_SOURCE) {
    statusText =
      'Geçersiz fiyat kaynağı'

    statusType = 'offline'

    connectionStatus = 'error'

  } else if (!internetOnline) {
    statusText =
      'İnternet bağlantısı yok'

    statusType = 'offline'

    connectionStatus = 'disconnected'

    error =
      'İnternet bağlantısı yok.'

  } else if (
    marketSnapshot.status === 'connecting' ||
    marketSnapshot.status === 'reconnecting'
  ) {
    statusText =
      'Bağlanıyor...'

    statusType = 'offline'

  } else if (!sourceConnected) {
    statusText =
      USE_CENTRAL
        ? (
            marketSnapshot.statusText ||
            'Merkezi fiyat akışı kapalı'
          )
        : 'Bağlantı kesildi'

    statusType = 'offline'

    error =
      error || statusText

  } else if (!allProductsReady) {
    statusText =
      'Güncel fiyat bekleniyor'

    statusType = 'offline'

    connectionStatus = 'stale'

    error =
      'Bazı fiyatlar eksik veya güncel değil.'

  } else if (isWeekend) {
    statusText =
      'Hafta Sonu'

    statusType = 'weekend'
  }

  // ========================================
  // GUNCELLEME ANAHTARI
  // ========================================

  const refreshKey =
    useMemo(() => {
      if (hideAllPrices) {
        return 0
      }

      return Object.values(
        visiblePrices
      ).reduce(
        (latest, product) =>
          Math.max(
            latest,
            product.updatedAt ||
            product.receivedAt ||
            0
          ),

        0
      )

    }, [
      visiblePrices,
      hideAllPrices,
    ])

  const lastUpdateTime =
    formatUpdateTime(
      marketSnapshot.lastUpdateTime
    )

  // ========================================
  // MEVCUT BILESENLERLE UYUMLU CIKTI
  // ========================================

  return {
    marketData,

    goldData,

    usdTryData,

    loading,

    error,

    dailyBasePrice,

    formatNumber,

    getChangeStyles,

    refreshKey,

    lastUpdateTime,

    isLive,

    statusText,

    statusType,

    haremPrices: visiblePrices,

    connectionStatus,

    allProductsReady:
      allProductsReady &&
      !hideAllPrices,

    source: 'Harem Altın',

    // Yeni merkezi sistem alanlari

    marketSource: MARKET_SOURCE,

    isCentralMode: USE_CENTRAL,

    internetOnline,

    realtimeConnected:
      USE_CENTRAL
        ? marketSnapshot.realtimeConnected === true
        : null,

    databaseHealthy:
      USE_CENTRAL
        ? marketSnapshot.databaseHealthy === true
        : null,

    serverConnected:
      USE_CENTRAL
        ? marketSnapshot.serverConnected === true
        : null,

    lastHeartbeat:
      USE_CENTRAL
        ? marketSnapshot.lastHeartbeat
        : null,

    lastPublishTime:
      USE_CENTRAL
        ? marketSnapshot.lastPublishTime
        : null,

    missingCodes:
      USE_CENTRAL
        ? marketSnapshot.missingCodes || []
        : [],
  }
}

export default useMarketData
