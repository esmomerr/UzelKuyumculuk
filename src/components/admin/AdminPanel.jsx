
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useNavigate } from 'react-router-dom'

import {
  updateMarketSetting,
} from '../../lib/marketSettings'

import {
  updateSecondMarketSetting,
} from '../../lib/secondMarketSettings'

import {
  signOutAdmin,
} from '../../lib/auth'

import {
  createMarketLog,
  getMarketLogs,
} from '../../lib/marketLogs'

import { supabase } from '../../lib/supabase'

import {
  PRODUCT_DEFINITIONS,
  calculateMarketPrices,
} from '../../services/priceEngine'

// ==========================================
// URUN TANIMLARI
// ==========================================

const products = PRODUCT_DEFINITIONS.map(
  (product) => ({
    key: product.key,
    title: product.name,
    showSell: !product.isScrap,
  })
)

const stepValues = [-50, -10, 10, 50]

// ==========================================
// FIYAT FORMATLAMA
// ==========================================

const formatCurrency = (value) => {
  if (!Number.isFinite(value)) {
    return '—'
  }

  return (
    new Intl.NumberFormat('tr-TR', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    }).format(value) + ' TL'
  )
}

const formatDifference = (value) => {
  if (!Number.isFinite(value)) {
    return '—'
  }

  const sign = value > 0 ? '+' : ''

  return sign + formatCurrency(value)
}

const getOffsets = (settings, productKey) => {
  return {
    buyOffset: Number(
      settings?.[productKey]?.buyOffset ?? 0
    ),

    sellOffset: Number(
      settings?.[productKey]?.sellOffset ?? 0
    ),
  }
}

const isValidOffset = (value) => {
  return (
    value !== '' &&
    value !== null &&
    value !== undefined &&
    Number.isFinite(Number(value))
  )
}

// ==========================================
// FIYAT GOSTERIM BILESENI
// ==========================================

function PricePair({
  title,
  buy,
  sell,
  showSell,
  highlight = false,
}) {
  return (
    <div
      className={
        highlight
          ? 'admin-price-box admin-price-highlight'
          : 'admin-price-box'
      }
    >
      <div className="admin-price-box-title">
        {title}
      </div>

      <div
        className={
          showSell
            ? 'admin-price-pair'
            : 'admin-price-pair admin-price-single'
        }
      >
        <div className="admin-price-value">
          <span>Alış</span>

          <strong>
            {formatCurrency(buy)}
          </strong>
        </div>

        {showSell && (
          <div className="admin-price-value">
            <span>Satış</span>

            <strong>
              {formatCurrency(sell)}
            </strong>
          </div>
        )}
      </div>
    </div>
  )
}

// ==========================================
// FIYAT FARKI GIRIS BILESENI
// ==========================================

function OffsetInput({
  label,
  value,
  disabled,
  onChange,
  onStep,
}) {
  return (
    <div className="admin-offset-field">
      <label>
        {label}

        <input
          type="number"
          step="1"
          value={value}
          disabled={disabled}
          onChange={(event) =>
            onChange(event.target.value)
          }
        />
      </label>

      <div className="admin-step-grid">
        {stepValues.map((amount) => (
          <button
            key={amount}
            type="button"
            className="admin-step-btn"
            disabled={disabled}
            onClick={() => onStep(amount)}
          >
            {amount > 0
              ? `+${amount}`
              : amount}
          </button>
        ))}
      </div>
    </div>
  )
}

// ==========================================
// ANA ADMIN PANELI
// ==========================================

function AdminPanel({
  marketState,
  secondMarketState,

  adminSettings,
  setAdminSettings,

  secondAdminSettings,
  setSecondAdminSettings,

  setIsAdminAuthenticated,
}) {
  const navigate = useNavigate()

  const saveLock = useRef(false)

  const [selectedStore, setSelectedStore] =
    useState('main')

  const [savingKey, setSavingKey] =
    useState('')

  const [message, setMessage] =
    useState('')

  const [messageType, setMessageType] =
    useState('success')

  const [logs, setLogs] =
    useState([])

  const [logsLoading, setLogsLoading] =
    useState(true)

  // ========================================
  // MAGAZALARA OZEL TASLAKLAR
  // ========================================

  const [storeDrafts, setStoreDrafts] =
    useState({
      main: {},
      carsi: {},
    })

  const selectedStoreTitle =
    selectedStore === 'main'
      ? 'Gebze Center Mağazası'
      : 'Çarşı Mağazası'

  const activeSettings =
    selectedStore === 'main'
      ? adminSettings
      : secondAdminSettings

  const activeMarketState =
    selectedStore === 'main'
      ? marketState
      : secondMarketState

  const activeDrafts =
    storeDrafts[selectedStore] || {}

  const isSaving = Boolean(savingKey)

  // ========================================
  // TASLAK AYARLARINI BIRLESTIR
  // ========================================

  const draftSettings = useMemo(() => {
    const result = {}

    products.forEach((product) => {
      result[product.key] = {
        ...getOffsets(
          activeSettings,
          product.key
        ),

        ...activeDrafts[product.key],
      }
    })

    return result
  }, [activeSettings, activeDrafts])

  // ========================================
  // HAREM BAGLANTI DURUMU
  // ========================================

  const haremPrices =
    activeMarketState?.haremPrices || {}

  const connectionStatus =
    activeMarketState?.connectionStatus ||
    'connecting'

  const isLive =
    activeMarketState?.isLive === true

  const lastUpdateTime =
    activeMarketState?.lastUpdateTime || '—'

  const statusText =
    activeMarketState?.statusText ||
    'Bağlanıyor...'

  const statusType =
    activeMarketState?.statusType ||
    'offline'

  // ========================================
  // MEVCUT MAGAZA FIYATLARI
  // ========================================

  const currentPriceMap = useMemo(() => {
    const result = {}

    const marketData =
      activeMarketState?.marketData || []

    marketData.forEach((product) => {
      result[product.key] = product
    })

    return result
  }, [activeMarketState?.marketData])

  // ========================================
  // YENI FIYAT ON IZLEMESI
  // ========================================

  const previewPriceMap = useMemo(() => {
    const calculatedPrices =
      calculateMarketPrices(
        haremPrices,
        draftSettings
      )

    const result = {}

    calculatedPrices.forEach((product) => {
      result[product.key] = product
    })

    return result
  }, [haremPrices, draftSettings])

  // ========================================
  // KAYDEDILMEMIS URUN SAYISI
  // ========================================

  const unsavedCount = products.filter(
    (product) => {
      const current = getOffsets(
        activeSettings,
        product.key
      )

      const draft =
        draftSettings[product.key]

      return (
        !isValidOffset(draft.buyOffset) ||
        Number(draft.buyOffset) !==
          current.buyOffset ||
        (
          product.showSell &&
          (
            !isValidOffset(draft.sellOffset) ||
            Number(draft.sellOffset) !==
              current.sellOffset
          )
        )
      )
    }
  ).length

  // ========================================
  // ISLEM GECMISINI GETIR
  // ========================================

  useEffect(() => {
    let cancelled = false

    const fetchLogs = async () => {
      try {
        const data = await getMarketLogs()

        if (!cancelled) {
          setLogs(data || [])
        }
      } catch (error) {
        console.error(
          'Loglar alınamadı:',
          error
        )
      } finally {
        if (!cancelled) {
          setLogsLoading(false)
        }
      }
    }

    fetchLogs()

    return () => {
      cancelled = true
    }
  }, [])

  // ========================================
  // MAGAZA DEGISTIR
  // ========================================

  const handleStoreChange = (event) => {
    if (saveLock.current) return

    setSelectedStore(event.target.value)

    setMessage('')
  }

  // ========================================
  // FIYAT FARKINI DEGISTIR
  // ========================================

  const handleChange = (
    productKey,
    field,
    value
  ) => {
    if (saveLock.current) return

    setStoreDrafts((previousDrafts) => {
      const previousStoreDrafts =
        previousDrafts[selectedStore] || {}

      return {
        ...previousDrafts,

        [selectedStore]: {
          ...previousStoreDrafts,

          [productKey]: {
            ...previousStoreDrafts[productKey],

            [field]: value,
          },
        },
      }
    })

    setMessage('')
  }

  // ========================================
  // HIZLI FIYAT FARKI BUTONLARI
  // ========================================

  const handleStepChange = (
    productKey,
    field,
    amount
  ) => {
    if (saveLock.current) return

    setStoreDrafts((previousDrafts) => {
      const previousStoreDrafts =
        previousDrafts[selectedStore] || {}

      const previousProductDraft =
        previousStoreDrafts[productKey] || {}

      const currentValue = Number(
        previousProductDraft[field] ??
          activeSettings[productKey]?.[field] ??
          0
      )

      return {
        ...previousDrafts,

        [selectedStore]: {
          ...previousStoreDrafts,

          [productKey]: {
            ...previousProductDraft,

            [field]:
              (
                Number.isFinite(currentValue)
                  ? currentValue
                  : 0
              ) + amount,
          },
        },
      }
    })

    setMessage('')
  }

  // ========================================
  // URUN TASLAGINI TEMIZLE
  // ========================================

  const clearProductDraft = (
    storeKey,
    productKey
  ) => {
    setStoreDrafts((previousDrafts) => {
      const nextStoreDrafts = {
        ...previousDrafts[storeKey],
      }

      delete nextStoreDrafts[productKey]

      return {
        ...previousDrafts,

        [storeKey]: nextStoreDrafts,
      }
    })
  }

  // ========================================
  // DEGISIKLIKLERI GERI AL
  // ========================================

  const handleReset = (productKey) => {
    if (saveLock.current) return

    clearProductDraft(
      selectedStore,
      productKey
    )

    setMessageType('success')

    setMessage(
      'Kaydedilmemiş değişiklikler geri alındı.'
    )
  }

  // ========================================
  // FIYAT FARKLARINI KAYDET
  // ========================================

  const handleSave = async (productKey) => {
    if (saveLock.current) return

    const product = products.find(
      (item) => item.key === productKey
    )

    if (!product) return

    const storeKey = selectedStore

    const storeTitle = selectedStoreTitle

    const current = getOffsets(
      activeSettings,
      productKey
    )

    const draft =
      draftSettings[productKey]

    const preview =
      previewPriceMap[productKey]

    // Guncel veri olmadan kaydetme.
    if (
      !isLive ||
      connectionStatus !== 'connected' ||
      !preview?.isReady
    ) {
      setMessageType('error')

      setMessage(
        'Güncel Harem verisi bulunmadığı için kayıt yapılamaz.'
      )

      return
    }

    // Gecersiz fark kontrolu.
    if (
      !isValidOffset(draft?.buyOffset) ||
      (
        product.showSell &&
        !isValidOffset(draft?.sellOffset)
      )
    ) {
      setMessageType('error')

      setMessage(
        'Geçerli bir alış ve satış farkı giriniz.'
      )

      return
    }

    const oldBuyOffset =
      current.buyOffset

    const oldSellOffset =
      current.sellOffset

    const newBuyOffset =
      Number(draft.buyOffset)

    const newSellOffset =
      product.showSell
        ? Number(draft.sellOffset)
        : 0

    // Degisiklik yoksa kaydetme.
    if (
      oldBuyOffset === newBuyOffset &&
      oldSellOffset === newSellOffset
    ) {
      clearProductDraft(
        storeKey,
        productKey
      )

      return
    }

    saveLock.current = true

    setSavingKey(productKey)

    setMessage('')

    let settingsSaved = false

    try {
      // ====================================
      // ADMIN OTURUM KONTROLU
      // ====================================

      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser()

      if (authError || !user) {
        throw new Error(
          'Admin oturumu doğrulanamadı.'
        )
      }

      // ====================================
      // ANA MAGAZA KAYIT ISLEMI
      // ====================================

      if (storeKey === 'main') {
        await updateMarketSetting(
          productKey,
          newBuyOffset,
          newSellOffset
        )

        settingsSaved = true

        setAdminSettings(
          (previousSettings) => ({
            ...previousSettings,

            [productKey]: {
              buyOffset: newBuyOffset,
              sellOffset: newSellOffset,
            },
          })
        )
      } else {
        // ==================================
        // CARSI MAGAZASI KAYIT ISLEMI
        // ==================================

        await updateSecondMarketSetting(
          productKey,
          newBuyOffset,
          newSellOffset
        )

        settingsSaved = true

        setSecondAdminSettings(
          (previousSettings) => ({
            ...previousSettings,

            [productKey]: {
              buyOffset: newBuyOffset,
              sellOffset: newSellOffset,
            },
          })
        )
      }

      // Sadece kaydedilen urunun
      // taslagini temizle.
      clearProductDraft(
        storeKey,
        productKey
      )

      // ====================================
      // ISLEM GECMISI OLUSTUR
      // ====================================

      await createMarketLog({
        productKey,

        productTitle:
          `${storeTitle} - ${product.title}`,

        oldBuyOffset,
        oldSellOffset,

        newBuyOffset,
        newSellOffset,

        adminEmail: user.email || '',
      })

      setMessageType('success')

      setMessage(
        `${storeTitle} / ${product.title} başarıyla kaydedildi.`
      )

      // ====================================
      // LOGLARI YENILE
      // ====================================

      try {
        const updatedLogs =
          await getMarketLogs()

        setLogs(updatedLogs || [])
      } catch (logError) {
        console.error(
          'Log listesi yenilenemedi:',
          logError
        )

        setMessageType('warning')

        setMessage(
          'Fiyat farkları kaydedildi ancak işlem geçmişi yenilenemedi.'
        )
      }
    } catch (error) {
      console.error(
        'Kayıt hatası:',
        error
      )

      setMessageType(
        settingsSaved
          ? 'warning'
          : 'error'
      )

      setMessage(
        settingsSaved
          ? 'Fiyat farkları kaydedildi ancak işlem geçmişi oluşturulamadı.'
          : 'Kayıt sırasında hata oluştu. Console ekranını kontrol ediniz.'
      )
    } finally {
      saveLock.current = false

      setSavingKey('')
    }
  }

  // ========================================
  // ADMIN CIKIS ISLEMI
  // ========================================

  const handleLogout = async () => {
    if (saveLock.current) return

    try {
      await signOutAdmin()

      setIsAdminAuthenticated(false)
    } catch (error) {
      console.error(
        'Çıkış hatası:',
        error
      )

      setMessageType('error')

      setMessage(
        'Çıkış işlemi gerçekleştirilemedi.'
      )
    }
  }

  // ========================================
  // MAGAZA SAYFASINA GIT
  // ========================================

  const handleGoHome = () => {
    if (saveLock.current) return

    navigate(
      selectedStore === 'main'
        ? '/'
        : '/carsi'
    )
  }

  // ========================================
  // ADMIN PANELI TASARIMI
  // ========================================

  return (
    <div className="admin-panel">

      {/* PANEL BASLIGI */}

      <div className="admin-panel-top">
        <div>
          <h3>Admin Panel</h3>

          <p>
            Gebze Center ve Çarşı mağazalarının
            fiyat farklarını ayrı ayrı yönetebilirsin.
          </p>

          {message && (
            <span
              role="status"
              className={
                `admin-message ${messageType}`
              }
            >
              {message}
            </span>
          )}
        </div>

        <div className="admin-panel-actions">
          <button
            className="admin-home-btn"
            onClick={handleGoHome}
            disabled={isSaving}
            type="button"
          >
            {selectedStore === 'main'
              ? 'Gebze Center Mağazasına Git'
              : 'Çarşı Mağazasına Git'}
          </button>

          <button
            className="admin-logout-btn"
            onClick={handleLogout}
            disabled={isSaving}
            type="button"
          >
            Çıkış Yap
          </button>
        </div>
      </div>

      {/* HAREM BAGLANTI BILGILERI */}

      <div className="admin-market-summary">
        <div className="admin-market-summary-head">
          <div>
            <h4>Canlı Piyasa Bağlantısı</h4>

            <p>Veri kaynağı: Harem Altın</p>
          </div>

          <div
            className={
              `live-status ${statusType}`
            }
          >
            <span className="live-dot" />

            <div className="live-info">
              <span className="live-text">
                {statusText}
              </span>

              <span className="live-time">
                Son veri: {lastUpdateTime}
              </span>
            </div>
          </div>
        </div>

        <div className="admin-summary-grid">
          <div className="admin-summary-item">
            <span>Toplam ürün</span>

            <strong>
              {products.length}
            </strong>
          </div>

          <div className="admin-summary-item">
            <span>Hazır ürün</span>

            <strong>
              {
                Object.values(
                  currentPriceMap
                ).filter(
                  (product) => product.isReady
                ).length
              }
              /{products.length}
            </strong>
          </div>

          <div className="admin-summary-item">
            <span>Kaydedilmemiş ürün</span>

            <strong>
              {unsavedCount}
            </strong>
          </div>

          <div className="admin-summary-item">
            <span>Minimum makas</span>

            <strong>50 TL</strong>
          </div>
        </div>

        {!isLive && (
          <div className="admin-connection-warning">
            Güncel canlı piyasa verisi bulunmuyor.
            Güvenlik nedeniyle fiyat farklarını
            kaydetme işlemi geçici olarak
            devre dışı bırakıldı.
          </div>
        )}
      </div>

      {/* MAGAZA SECIMI */}

      <div className="admin-store-selector">
        <label htmlFor="store-selector">
          Fiyat Listesi
        </label>

        <select
          id="store-selector"
          value={selectedStore}
          onChange={handleStoreChange}
          disabled={isSaving}
        >
          <option value="main">
            Gebze Center Mağazası
          </option>

          <option value="carsi">
            Çarşı Mağazası
          </option>
        </select>

        <div
          className={
            `admin-store-indicator ${
              selectedStore === 'main'
                ? 'main'
                : 'carsi'
            }`
          }
        >
          Şu anda düzenlenen liste:

          <strong>
            {selectedStoreTitle}
          </strong>
        </div>
      </div>

      {/* FIYATLANDIRMA ACIKLAMASI */}

      <div className="admin-pricing-info">
        <strong>
          Fiyatlandırma kuralları
        </strong>

        <p>
          Alış farkı Harem referans alış fiyatından
          düşülür. Satış farkı Harem referans satış
          fiyatına eklenir. Alış fiyatları aşağıya,
          satış fiyatları yukarıya 50 TL
          katlarına yuvarlanır.
        </p>

        <p>
          Satış fiyatı Harem referans satışının
          altında kalamaz. Alış ve satış arasında
          en az 50 TL fark korunur.
        </p>
      </div>

      {/* URUN KARTLARI */}

      <div className="admin-grid">
        {products.map((product) => {
          const current =
            currentPriceMap[product.key]

          const preview =
            previewPriceMap[product.key]

          const draft =
            draftSettings[product.key]

          const savedOffsets = getOffsets(
            activeSettings,
            product.key
          )

          const validOffsets =
            isValidOffset(draft.buyOffset) &&
            (
              !product.showSell ||
              isValidOffset(draft.sellOffset)
            )

          const hasChanges =
            !validOffsets ||
            Number(draft.buyOffset) !==
              savedOffsets.buyOffset ||
            (
              product.showSell &&
              Number(draft.sellOffset) !==
                savedOffsets.sellOffset
            )

          const isReady =
            validOffsets &&
            preview?.isReady === true

          const canSave =
            isLive &&
            connectionStatus === 'connected' &&
            isReady &&
            hasChanges &&
            !isSaving

          const buyDifference =
            isReady
              ? preview.buyValue -
                preview.referenceBuy
              : null

          const sellDifference =
            isReady && product.showSell
              ? preview.sellValue -
                preview.referenceSell
              : null

          const buyChange =
            isReady && current?.isReady
              ? preview.buyValue -
                current.buyValue
              : null

          const sellChange =
            isReady &&
            current?.isReady &&
            product.showSell
              ? preview.sellValue -
                current.sellValue
              : null

          return (
            <div
              className={
                `admin-card ${
                  hasChanges
                    ? 'admin-card-dirty'
                    : ''
                }`
              }
              key={
                `${selectedStore}-${product.key}`
              }
            >

              {/* URUN BASLIGI */}

              <div className="admin-product-head">
                <h4>{product.title}</h4>

                {hasChanges && (
                  <span className="admin-dirty-badge">
                    Kaydedilmedi
                  </span>
                )}
              </div>

              {/* HAREM REFERANS FIYATLARI */}

              <PricePair
                title={
                  product.showSell
                    ? 'Harem Referans Fiyatı'
                    : 'Has Altın × Milyem'
                }
                buy={current?.referenceBuy}
                sell={current?.referenceSell}
                showSell={product.showSell}
              />

              {product.key === 'ataAltin' && (
                <div className="admin-reference-note">
                  Alış: Eski Ata Altın
                  <br />
                  Satış: Yeni Ata Altın
                </div>
              )}

              {/* MEVCUT MAGAZA FIYATLARI */}

              <PricePair
                title="Mevcut Mağaza Fiyatı"
                buy={current?.buyValue}
                sell={current?.sellValue}
                showSell={product.showSell}
              />

              {/* ALIS FARKI */}

              <OffsetInput
                label="Alış Farkı (TL)"
                value={draft.buyOffset}
                disabled={isSaving}
                onChange={(value) =>
                  handleChange(
                    product.key,
                    'buyOffset',
                    value
                  )
                }
                onStep={(amount) =>
                  handleStepChange(
                    product.key,
                    'buyOffset',
                    amount
                  )
                }
              />

              {/* SATIS FARKI */}

              {product.showSell && (
                <OffsetInput
                  label="Satış Farkı (TL)"
                  value={draft.sellOffset}
                  disabled={isSaving}
                  onChange={(value) =>
                    handleChange(
                      product.key,
                      'sellOffset',
                      value
                    )
                  }
                  onStep={(amount) =>
                    handleStepChange(
                      product.key,
                      'sellOffset',
                      amount
                    )
                  }
                />
              )}

              {/* YENI FIYAT ON IZLEMESI */}

              <PricePair
                title="Yeni Fiyat Ön İzlemesi"
                buy={
                  isReady
                    ? preview.buyValue
                    : null
                }
                sell={
                  isReady
                    ? preview.sellValue
                    : null
                }
                showSell={product.showSell}
                highlight
              />

              {/* FIYAT FARKI DETAYLARI */}

              <div className="admin-price-details">
                <div className="admin-detail-row">
                  <span>
                    Harem alışına göre fark
                  </span>

                  <strong>
                    {formatDifference(
                      buyDifference
                    )}
                  </strong>
                </div>

                {product.showSell && (
                  <div className="admin-detail-row">
                    <span>
                      Harem satışına göre fark
                    </span>

                    <strong>
                      {formatDifference(
                        sellDifference
                      )}
                    </strong>
                  </div>
                )}

                <div className="admin-detail-row">
                  <span>
                    Mevcut alışa göre değişim
                  </span>

                  <strong>
                    {formatDifference(
                      buyChange
                    )}
                  </strong>
                </div>

                {product.showSell && (
                  <div className="admin-detail-row">
                    <span>
                      Mevcut satışa göre değişim
                    </span>

                    <strong>
                      {formatDifference(
                        sellChange
                      )}
                    </strong>
                  </div>
                )}

                {product.showSell && (
                  <div className="admin-detail-row admin-spread-row">
                    <span>
                      Alış-satış makası
                    </span>

                    <strong>
                      {formatCurrency(
                        isReady
                          ? preview.spread
                          : null
                      )}
                    </strong>
                  </div>
                )}
              </div>

              {/* FIYAT GUVENLIK KONTROLU */}

              {!validOffsets ? (
                <div className="admin-price-protection danger">
                  Geçerli bir fiyat farkı giriniz.
                </div>
              ) : !isReady ? (
                <div className="admin-price-protection danger">
                  Güncel veri bekleniyor veya
                  hesaplanan fiyat geçersiz.
                </div>
              ) : preview.isProtected ? (
                <div className="admin-price-protection warning">
                  <strong>
                    Otomatik fiyat koruması aktif
                  </strong>

                  <p>
                    Hesaplanan satış fiyatı,
                    referans satış fiyatı veya
                    minimum makas kuralı nedeniyle
                    otomatik olarak yükseltildi.
                  </p>
                </div>
              ) : (
                <div className="admin-price-protection success">
                  Fiyat güvenlik kontrolleri başarılı.
                </div>
              )}

              {/* KAYDET VE GERI AL */}

              <div className="admin-card-actions">
                <button
                  className="admin-reset-btn"
                  type="button"
                  disabled={
                    !hasChanges || isSaving
                  }
                  onClick={() =>
                    handleReset(product.key)
                  }
                >
                  Geri Al
                </button>

                <button
                  className="admin-save-btn"
                  type="button"
                  disabled={!canSave}
                  onClick={() =>
                    handleSave(product.key)
                  }
                >
                  {savingKey === product.key
                    ? 'Kaydediliyor...'
                    : 'Kaydet'}
                </button>
              </div>

            </div>
          )
        })}
      </div>

      {/* ISLEM GECMISI */}

      <div className="admin-log-panel">
        <h3>Son Değişiklikler</h3>

        <div className="admin-log-list">
          {logsLoading ? (
            <p className="admin-log-empty">
              İşlem geçmişi yükleniyor...
            </p>
          ) : logs.length === 0 ? (
            <p className="admin-log-empty">
              Henüz log yok.
            </p>
          ) : (
            logs.map((log) => (
              <div
                className="admin-log-item"
                key={log.id}
              >
                <div className="admin-log-head">
                  <strong>
                    {log.product_title}
                  </strong>

                  <span>
                    {new Date(
                      log.created_at
                    ).toLocaleString('tr-TR', {
                      timeZone: 'Europe/Istanbul',
                    })}
                  </span>
                </div>

                <div className="admin-log-body">
                  <p>
                    Alış: {log.old_buy_offset}
                    {' → '}
                    {log.new_buy_offset}
                  </p>

                  <p>
                    Satış: {log.old_sell_offset}
                    {' → '}
                    {log.new_sell_offset}
                  </p>

                  <p>
                    Admin:{' '}
                    {
                      log.admin_email ||
                      'Bilinmiyor'
                    }
                  </p>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

    </div>
  )
}

export default AdminPanel
