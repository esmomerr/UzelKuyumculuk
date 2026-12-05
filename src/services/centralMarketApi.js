
import { supabase } from '../lib/supabase'

import {
  CENTRAL_PRODUCT_CODES,
  mergePriceIntoCache,
  mergeFeedStatus,
  evaluateCentralState,
} from './centralMarketSafety'

export { CENTRAL_PRODUCT_CODES }

// ==========================================
// AYARLAR
// ==========================================

const PRICE_TABLE = 'harem_live_prices'

const STATUS_TABLE = 'harem_feed_status'

const CHECK_INTERVAL = 1000

const SYNC_INTERVAL = 10000

const RECONNECT_INTERVAL = 5000

const REQUEST_TIMEOUT = 10000

// ==========================================
// SERVIS DURUMU
// ==========================================

const subscribers = new Set()

let priceCache = new Map()

let feedStatus = null

let channel = null

let checkTimer = null

let syncTimer = null

let reconnectTimer = null

let running = false

let realtimeConnected = false

let databaseHealthy = false

let initialized = false

let syncInProgress = false

let generation = 0

let lastSignature = ''

let lastError = null

let pendingEvents = []

let sharedState =
  evaluateCentralState()

// ==========================================
// DURUM BILDIRIMI
// ==========================================

function notifySubscribers() {
  for (const listener of subscribers) {
    try {
      listener()

    } catch (error) {
      console.error(
        '[CENTRAL] Abone hatasi:',
        error
      )
    }
  }
}

function evaluateState() {
  const nextState =
    evaluateCentralState({
      priceCache,
      feedStatus,
      running,
      initialized,
      realtimeConnected,
      databaseHealthy,
      lastError,
    })

  const signature =
    JSON.stringify(nextState)

  if (signature === lastSignature) {
    return
  }

  lastSignature = signature

  sharedState = nextState

  notifySubscribers()
}

// ==========================================
// CACHE TEMIZLEME
// ==========================================

function resetConnectionState() {
  realtimeConnected = false

  databaseHealthy = false

  initialized = false

  syncInProgress = false

  priceCache.clear()

  feedStatus = null

  pendingEvents = []
}

// ==========================================
// REALTIME OLAYLARI
// ==========================================

function applyPriceEvent(payload) {
  if (payload.eventType === 'DELETE') {
    const code = payload.old?.code

    if (code) {
      priceCache.delete(code)

    } else {
      priceCache.clear()

      databaseHealthy = false
    }

    return
  }

  mergePriceIntoCache(
    priceCache,
    payload.new
  )
}

function applyStatusEvent(payload) {
  if (payload.eventType === 'DELETE') {
    feedStatus = null

    return
  }

  feedStatus = mergeFeedStatus(
    feedStatus,
    payload.new
  )
}

function handleRealtimeEvent(
  type,
  payload
) {
  if (
    !running ||
    !realtimeConnected
  ) {
    return
  }

  if (syncInProgress) {
    pendingEvents.push({
      type,
      payload,
    })
  }

  if (type === 'price') {
    applyPriceEvent(payload)

  } else {
    applyStatusEvent(payload)
  }

  evaluateState()
}

// ==========================================
// VERITABANI SENKRONIZASYONU
// ==========================================

async function syncDatabase() {
  if (
    !running ||
    !realtimeConnected ||
    syncInProgress
  ) {
    return
  }

  const currentGeneration =
    generation

  syncInProgress = true

  pendingEvents = []

  try {
    const signal =
      AbortSignal.timeout(
        REQUEST_TIMEOUT
      )

    const [
      priceResult,
      statusResult,
    ] = await Promise.all([
      supabase
        .from(PRICE_TABLE)
        .select(
          'code,buy,sell,source_time,received_at,updated_at,raw_data'
        )
        .abortSignal(signal),

      supabase
        .from(STATUS_TABLE)
        .select('*')
        .eq('id', 1)
        .single()
        .abortSignal(signal),
    ])

    if (
      !running ||
      !realtimeConnected ||
      currentGeneration !== generation
    ) {
      return
    }

    if (priceResult.error) {
      throw priceResult.error
    }

    if (statusResult.error) {
      throw statusResult.error
    }

    // Yeni veritabani goruntusu

    const nextCache = new Map()

    for (const row of priceResult.data || []) {
      mergePriceIntoCache(
        nextCache,
        row
      )
    }

    priceCache = nextCache

    feedStatus = mergeFeedStatus(
      null,
      statusResult.data
    )

    databaseHealthy = true

    // Okuma devam ederken gelen
    // Realtime olaylarini tekrar uygula.

    for (const event of pendingEvents) {
      if (event.type === 'price') {
        applyPriceEvent(event.payload)

      } else {
        applyStatusEvent(event.payload)
      }
    }

    initialized = true

    lastError = null

  } catch (error) {
    if (
      currentGeneration !== generation
    ) {
      return
    }

    databaseHealthy = false

    lastError =
      error?.message ||
      'Merkezi veri okunamadi.'

    console.error(
      '[CENTRAL] Senkronizasyon hatasi:',
      lastError
    )

  } finally {
    if (
      currentGeneration === generation
    ) {
      pendingEvents = []

      syncInProgress = false

      evaluateState()
    }
  }
}

// ==========================================
// YENIDEN BAGLANMA
// ==========================================

function scheduleReconnect() {
  if (
    !running ||
    reconnectTimer
  ) {
    return
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.onLine === false
  ) {
    return
  }

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null

    if (!running) {
      return
    }

    void connectRealtime().catch(
      (error) => {
        lastError =
          error?.message ||
          'Realtime baglanti hatasi.'

        evaluateState()

        scheduleReconnect()
      }
    )

  }, RECONNECT_INTERVAL)
}

// ==========================================
// REALTIME BAGLANTISI
// ==========================================

async function connectRealtime() {
  const currentGeneration =
    ++generation

  resetConnectionState()

  evaluateState()

  if (channel) {
    const previousChannel = channel

    channel = null

    await supabase.removeChannel(
      previousChannel
    )
  }

  if (
    !running ||
    currentGeneration !== generation
  ) {
    return
  }

  channel = supabase
    .channel(
      `central-market-${currentGeneration}`
    )

    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: PRICE_TABLE,
      },

      (payload) => {
        if (
          currentGeneration === generation
        ) {
          handleRealtimeEvent(
            'price',
            payload
          )
        }
      }
    )

    .on(
      'postgres_changes',
      {
        event: '*',
        schema: 'public',
        table: STATUS_TABLE,
      },

      (payload) => {
        if (
          currentGeneration === generation
        ) {
          handleRealtimeEvent(
            'status',
            payload
          )
        }
      }
    )

    .subscribe((status) => {
      if (
        !running ||
        currentGeneration !== generation
      ) {
        return
      }

      console.log(
        '[CENTRAL] Realtime:',
        status
      )

      if (status === 'SUBSCRIBED') {
        realtimeConnected = true

        lastError = null

        clearTimeout(reconnectTimer)

        reconnectTimer = null

        void syncDatabase()

      } else if (
        status === 'CHANNEL_ERROR' ||
        status === 'TIMED_OUT' ||
        status === 'CLOSED'
      ) {
        generation++

        resetConnectionState()

        lastError =
          `Realtime baglanti durumu: ${status}`

        scheduleReconnect()
      }

      evaluateState()
    })
}

// ==========================================
// INTERNET KONTROLLERI
// ==========================================

function handleOffline() {
  generation++

  resetConnectionState()

  lastError = 'Internet baglantisi yok.'

  clearTimeout(reconnectTimer)

  reconnectTimer = null

  evaluateState()
}

function handleOnline() {
  if (!running) {
    return
  }

  clearTimeout(reconnectTimer)

  reconnectTimer = null

  lastError = null

  void connectRealtime().catch(
    (error) => {
      lastError = error.message

      evaluateState()

      scheduleReconnect()
    }
  )
}

// ==========================================
// SERVISI BASLAT
// ==========================================

export function startCentralMarket() {
  if (running) {
    return
  }

  running = true

  lastError = null

  lastSignature = ''

  resetConnectionState()

  evaluateState()

  checkTimer = setInterval(
    evaluateState,
    CHECK_INTERVAL
  )

  syncTimer = setInterval(
    () => {
      void syncDatabase()
    },
    SYNC_INTERVAL
  )

  if (typeof window !== 'undefined') {
    window.addEventListener(
      'offline',
      handleOffline
    )

    window.addEventListener(
      'online',
      handleOnline
    )
  }

  if (
    typeof navigator !== 'undefined' &&
    navigator.onLine === false
  ) {
    handleOffline()

    return
  }

  void connectRealtime().catch(
    (error) => {
      lastError = error.message

      evaluateState()

      scheduleReconnect()
    }
  )
}

// ==========================================
// SERVISI DURDUR
// ==========================================

export async function stopCentralMarket() {
  running = false

  generation++

  clearInterval(checkTimer)

  clearInterval(syncTimer)

  clearTimeout(reconnectTimer)

  checkTimer = null

  syncTimer = null

  reconnectTimer = null

  if (typeof window !== 'undefined') {
    window.removeEventListener(
      'offline',
      handleOffline
    )

    window.removeEventListener(
      'online',
      handleOnline
    )
  }

  resetConnectionState()

  lastError = null

  evaluateState()

  if (channel) {
    const previousChannel = channel

    channel = null

    await supabase.removeChannel(
      previousChannel
    )
  }
}

// ==========================================
// REACT ABONELIGI
// ==========================================

export function subscribeCentralMarket(
  listener
) {
  subscribers.add(listener)

  if (!running) {
    startCentralMarket()
  }

  return () => {
    subscribers.delete(listener)

    if (subscribers.size === 0) {
      void stopCentralMarket().catch(
        (error) => {
          console.error(
            '[CENTRAL] Kapatma hatasi:',
            error
          )
        }
      )
    }
  }
}

// ==========================================
// DISARI AKTARILAN FONKSIYONLAR
// ==========================================

export function getCentralMarketSnapshot() {
  return sharedState
}

export function getCentralPrices() {
  return {
    ...sharedState.prices,
  }
}

export function getCentralProduct(
  productKey
) {
  const code =
    CENTRAL_PRODUCT_CODES[productKey]

  if (!code) {
    return null
  }

  return (
    sharedState.prices[code] ||
    null
  )
}

export function isCentralMarketLive() {
  return sharedState.isLive
}
