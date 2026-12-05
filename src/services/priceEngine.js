
export const PRICE_ROUNDING = 50
export const MINIMUM_SPREAD = 50

export const PRODUCT_DEFINITIONS = [
  {
    key: 'gramAltin',
    name: '24 Ayar Gram',
    buyCode: 'KULCEALTIN',
    sellCode: 'KULCEALTIN',
  },
  {
    key: 'ayar22',
    name: '22 Ayar Gram',
    buyCode: 'AYAR22',
    sellCode: 'AYAR22',
  },
  {
    key: 'yeniCeyrek',
    name: 'Yeni Çeyrek',
    buyCode: 'CEYREK_YENI',
    sellCode: 'CEYREK_YENI',
  },
  {
    key: 'eskiCeyrek',
    name: 'Eski Çeyrek',
    buyCode: 'CEYREK_ESKI',
    sellCode: 'CEYREK_ESKI',
  },
  {
    key: 'yeniYarim',
    name: 'Yeni Yarım',
    buyCode: 'YARIM_YENI',
    sellCode: 'YARIM_YENI',
  },
  {
    key: 'eskiYarim',
    name: 'Eski Yarım',
    buyCode: 'YARIM_ESKI',
    sellCode: 'YARIM_ESKI',
  },
  {
    key: 'yeniTam',
    name: 'Yeni Tam',
    buyCode: 'TEK_YENI',
    sellCode: 'TEK_YENI',
  },
  {
    key: 'eskiTam',
    name: 'Eski Tam',
    buyCode: 'TEK_ESKI',
    sellCode: 'TEK_ESKI',
  },
  {
    key: 'ataAltin',
    name: 'Ata Altın',
    buyCode: 'ATA_ESKI',
    sellCode: 'ATA_YENI',
  },
  {
    key: 'hurda8',
    name: '8 Ayar Hurda',
    buyCode: 'ALTIN',
    milyem: 0.250,
    isScrap: true,
  },
  {
    key: 'hurda14',
    name: '14 Ayar Hurda',
    buyCode: 'ALTIN',
    milyem: 0.475,
    isScrap: true,
  },
  {
    key: 'hurda18',
    name: '18 Ayar Hurda',
    buyCode: 'ALTIN',
    milyem: 0.675,
    isScrap: true,
  },
  {
    key: 'hurda22',
    name: '22 Ayar Hurda',
    buyCode: 'ALTIN',
    milyem: 0.875,
    isScrap: true,
  },
]

export const formatPrice = (value) => {
  if (!Number.isFinite(value)) {
    return 'Bekleniyor...'
  }

  return new Intl.NumberFormat('tr-TR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value)
}

export const roundBuyPrice = (value) => {
  return Math.floor(value / PRICE_ROUNDING)
    * PRICE_ROUNDING
}

export const roundSellPrice = (value) => {
  return Math.ceil(value / PRICE_ROUNDING)
    * PRICE_ROUNDING
}

const isValidPrice = (value) => {
  return Number.isFinite(value) && value > 0
}

const normalizeOffset = (value) => {
  const number = Number(value ?? 0)
  return Number.isFinite(number) ? number : NaN
}

const createUnavailableProduct = (product) => ({
  key: product.key,
  name: product.name,
  buy: 'Bekleniyor...',
  sell: product.isScrap ? '-' : 'Bekleniyor...',
  buyValue: null,
  sellValue: null,
  referenceBuy: null,
  referenceSell: null,
  spread: null,
  isReady: false,
  isProtected: false,
  change: '-',
  changeValue: null,
})

export const calculateProductPrice = (
  product,
  haremPrices,
  adminSettings = {}
) => {
  const buySource = haremPrices?.[product.buyCode]
  const sellSource = haremPrices?.[product.sellCode]

  const buyOffset = normalizeOffset(
    adminSettings?.[product.key]?.buyOffset
  )

  const sellOffset = normalizeOffset(
    adminSettings?.[product.key]?.sellOffset
  )

  if (
    !Number.isFinite(buyOffset) ||
    !Number.isFinite(sellOffset) ||
    !isValidPrice(buySource?.buy)
  ) {
    return createUnavailableProduct(product)
  }

  // Hurda altın hesaplamaları
  if (product.isScrap) {
    const referenceBuy =
      buySource.buy * product.milyem

    const finalBuy = roundBuyPrice(
      referenceBuy - buyOffset
    )

    if (!isValidPrice(finalBuy)) {
      return createUnavailableProduct(product)
    }

    return {
      key: product.key,
      name: product.name,
      buy: formatPrice(finalBuy),
      sell: '-',
      buyValue: finalBuy,
      sellValue: null,
      referenceBuy,
      referenceSell: null,
      spread: null,
      buyOffset,
      sellOffset: 0,
      isReady: true,
      isProtected: false,
      sourceTime: buySource.sourceTime,
      receivedAt: buySource.receivedAt,
      change: '-',
      changeValue: null,
    }
  }

  // Normal altın ürünleri
  if (!isValidPrice(sellSource?.sell)) {
    return createUnavailableProduct(product)
  }

  const referenceBuy = buySource.buy
  const referenceSell = sellSource.sell

  if (referenceSell < referenceBuy) {
    return createUnavailableProduct(product)
  }

  const rawBuy = referenceBuy - buyOffset
  const rawSell = referenceSell + sellOffset

  const finalBuy = roundBuyPrice(rawBuy)

  if (
    !isValidPrice(finalBuy) ||
    !isValidPrice(rawSell)
  ) {
    return createUnavailableProduct(product)
  }

  // Satış fiyatı Harem'in altında kalamaz.
  // Alış ve satış arasında minimum makas korunur.
  const protectedSell = Math.max(
    rawSell,
    referenceSell,
    finalBuy + MINIMUM_SPREAD
  )

  const finalSell = roundSellPrice(protectedSell)

  if (!isValidPrice(finalSell)) {
    return createUnavailableProduct(product)
  }

  const isProtected = protectedSell > rawSell

  return {
    key: product.key,
    name: product.name,

    buy: formatPrice(finalBuy),
    sell: formatPrice(finalSell),

    buyValue: finalBuy,
    sellValue: finalSell,

    referenceBuy,
    referenceSell,

    buyOffset,
    sellOffset,

    spread: finalSell - finalBuy,

    isReady: true,
    isProtected,

    sourceTime: sellSource.sourceTime,
    buySourceTime: buySource.sourceTime,
    sellSourceTime: sellSource.sourceTime,

    receivedAt: Math.min(
      buySource.receivedAt ?? 0,
      sellSource.receivedAt ?? 0
    ),

    change: '-',
    changeValue: null,
  }
}

export const calculateMarketPrices = (
  haremPrices,
  adminSettings = {}
) => {
  return PRODUCT_DEFINITIONS.map((product) =>
    calculateProductPrice(
      product,
      haremPrices,
      adminSettings
    )
  )
}
