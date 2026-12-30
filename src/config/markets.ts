// ============================================================
// Orion Multi-Market Directory & Symbol Normalizer
// Soporta: Crypto (Binance/Bybit), Forex/CFDs (MT4/MT5), Solana SPL (Jupiter)
// ============================================================

export type MarketCategory = 'crypto' | 'forex' | 'commodities' | 'indices' | 'synthetics' | 'solana';

export interface MarketPair {
  symbol: string;
  name: string;
  category: MarketCategory;
  base: string;
  quote: string;
  description?: string;
  defaultBroker?: 'binance' | 'bybit' | 'mt5' | 'jupiter';
}

export const FOREX_PAIRS: MarketPair[] = [
  { symbol: 'EURUSD', name: 'Euro / Dólar USD', category: 'forex', base: 'EUR', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'GBPUSD', name: 'Libra / Dólar USD', category: 'forex', base: 'GBP', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'USDJPY', name: 'Dólar USD / Yen Japonés', category: 'forex', base: 'USD', quote: 'JPY', defaultBroker: 'mt5' },
  { symbol: 'AUDUSD', name: 'Dólar Australiano / USD', category: 'forex', base: 'AUD', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'USDCAD', name: 'Dólar USD / Dólar Canadiense', category: 'forex', base: 'USD', quote: 'CAD', defaultBroker: 'mt5' },
  { symbol: 'USDCHF', name: 'Dólar USD / Franco Suizo', category: 'forex', base: 'USD', quote: 'CHF', defaultBroker: 'mt5' },
  { symbol: 'NZDUSD', name: 'Dólar Neozelandés / USD', category: 'forex', base: 'NZD', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'EURGBP', name: 'Euro / Libra', category: 'forex', base: 'EUR', quote: 'GBP', defaultBroker: 'mt5' },
  { symbol: 'EURJPY', name: 'Euro / Yen Japonés', category: 'forex', base: 'EUR', quote: 'JPY', defaultBroker: 'mt5' },
  { symbol: 'GBPJPY', name: 'Libra / Yen Japonés', category: 'forex', base: 'GBP', quote: 'JPY', defaultBroker: 'mt5' },
];

export const COMMODITY_PAIRS: MarketPair[] = [
  { symbol: 'XAUUSD', name: 'Oro / Dólar USD (Gold)', category: 'commodities', base: 'XAU', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'XAGUSD', name: 'Plata / Dólar USD (Silver)', category: 'commodities', base: 'XAG', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'WTIUSD', name: 'Petróleo WTI Crudo', category: 'commodities', base: 'WTI', quote: 'USD', defaultBroker: 'mt5' },
];

export const INDEX_PAIRS: MarketPair[] = [
  { symbol: 'US30', name: 'Dow Jones Industrial 30', category: 'indices', base: 'US30', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'NAS100', name: 'Nasdaq 100 Index', category: 'indices', base: 'NAS100', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'SPX500', name: 'S&P 500 Index', category: 'indices', base: 'SPX500', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'GER40', name: 'DAX 40 Alemania', category: 'indices', base: 'GER40', quote: 'EUR', defaultBroker: 'mt5' },
];

export const SYNTHETIC_PAIRS: MarketPair[] = [
  { symbol: 'BOOM1000', name: 'Boom 1000 Index (Deriv)', category: 'synthetics', base: 'BOOM1000', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'BOOM500', name: 'Boom 500 Index (Deriv)', category: 'synthetics', base: 'BOOM500', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'BOOM300', name: 'Boom 300 Index (Deriv)', category: 'synthetics', base: 'BOOM300', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'CRASH1000', name: 'Crash 1000 Index (Deriv)', category: 'synthetics', base: 'CRASH1000', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'CRASH500', name: 'Crash 500 Index (Deriv)', category: 'synthetics', base: 'CRASH500', quote: 'USD', defaultBroker: 'mt5' },
  { symbol: 'CRASH300', name: 'Crash 300 Index (Deriv)', category: 'synthetics', base: 'CRASH300', quote: 'USD', defaultBroker: 'mt5' },
];

export const CRYPTO_PAIRS: MarketPair[] = [
  { symbol: 'BTCUSDT', name: 'Bitcoin', category: 'crypto', base: 'BTC', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'ETHUSDT', name: 'Ethereum', category: 'crypto', base: 'ETH', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'SOLUSDT', name: 'Solana', category: 'crypto', base: 'SOL', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'BNBUSDT', name: 'BNB', category: 'crypto', base: 'BNB', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'XRPUSDT', name: 'XRP', category: 'crypto', base: 'XRP', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'DOGEUSDT', name: 'Dogecoin', category: 'crypto', base: 'DOGE', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'ADAUSDT', name: 'Cardano', category: 'crypto', base: 'ADA', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'AVAXUSDT', name: 'Avalanche', category: 'crypto', base: 'AVAX', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'LINKUSDT', name: 'Chainlink', category: 'crypto', base: 'LINK', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'LTCUSDT', name: 'Litecoin', category: 'crypto', base: 'LTC', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'DOTUSDT', name: 'Polkadot', category: 'crypto', base: 'DOT', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'TRXUSDT', name: 'TRON', category: 'crypto', base: 'TRX', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'PEPEUSDT', name: 'Pepe', category: 'crypto', base: 'PEPE', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'SHIBUSDT', name: 'Shiba Inu', category: 'crypto', base: 'SHIB', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'AAVEUSDT', name: 'Aave', category: 'crypto', base: 'AAVE', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'ARBUSDT', name: 'Arbitrum', category: 'crypto', base: 'ARB', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'OPUSDT', name: 'Optimism', category: 'crypto', base: 'OP', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'SUIUSDT', name: 'Sui', category: 'crypto', base: 'SUI', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'NEARUSDT', name: 'NEAR Protocol', category: 'crypto', base: 'NEAR', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'APTUSDT', name: 'Aptos', category: 'crypto', base: 'APT', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'INJUSDT', name: 'Injective', category: 'crypto', base: 'INJ', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'ATOMUSDT', name: 'Cosmos', category: 'crypto', base: 'ATOM', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'JUPUSDT', name: 'Jupiter', category: 'crypto', base: 'JUP', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'RAYUSDT', name: 'Raydium', category: 'crypto', base: 'RAY', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'WIFUSDT', name: 'dogwifhat', category: 'crypto', base: 'WIF', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'BONKUSDT', name: 'Bonk', category: 'crypto', base: 'BONK', quote: 'USDT', defaultBroker: 'binance' },
  { symbol: 'RENDERUSDT', name: 'Render', category: 'crypto', base: 'RENDER', quote: 'USDT', defaultBroker: 'binance' },
];

export const ALL_ORION_MARKETS: MarketPair[] = [
  ...CRYPTO_PAIRS,
  ...FOREX_PAIRS,
  ...COMMODITY_PAIRS,
  ...INDEX_PAIRS,
  ...SYNTHETIC_PAIRS,
];

const KNOWN_QUOTES = ['USDT', 'USDC', 'BUSD', 'FDUSD', 'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'BTC', 'ETH'];

/**
 * Normaliza símbolos según el broker y tipo de mercado.
 * Evita mutar pares de Forex (como EURUSD -> EURUSDUSDT).
 */
export function normalizeAnyMarketSymbol(symbol: string, broker?: string): string {
  if (!symbol) return '';
  const clean = symbol.trim().toUpperCase().replace(/[\/\-_:]/g, '');

  // 1. Si es broker MetaTrader (MT5) o coincide con pares de Forex/Commodities/Indices conocidos
  const isMt = broker === 'mt5';
  const isForexOrCfd = FOREX_PAIRS.some((p) => clean.startsWith(p.symbol)) ||
    COMMODITY_PAIRS.some((p) => clean.startsWith(p.symbol)) ||
    INDEX_PAIRS.some((p) => clean.startsWith(p.symbol)) ||
    SYNTHETIC_PAIRS.some((p) => clean.startsWith(p.symbol));

  if (isMt || isForexOrCfd) {
    // Si viene con sufijo común de broker MT5 (e.g. EURUSDm, EURUSD.pro, EURUSD_i)
    for (const p of [...FOREX_PAIRS, ...COMMODITY_PAIRS, ...INDEX_PAIRS, ...SYNTHETIC_PAIRS]) {
      if (clean.startsWith(p.symbol)) {
        return p.symbol;
      }
    }
    return clean;
  }

  // 2. Si ya termina en una cotización conocida, respetarla
  for (const q of KNOWN_QUOTES) {
    if (clean.endsWith(q) && clean.length > q.length) {
      return clean;
    }
  }

  // 3. Cripto por defecto sin cotización explícita -> USDT
  return `${clean}USDT`;
}

/**
 * Da formato con barra '/' para lectura limpia en UI y logs.
 */
export function formatMarketPair(symbol: string): string {
  if (!symbol) return '';
  const s = symbol.trim().toUpperCase();
  if (s.includes('/')) return s;

  // Revisar Forex
  const forex = FOREX_PAIRS.find((p) => p.symbol === s);
  if (forex) return `${forex.base}/${forex.quote}`;

  // Revisar Commodities
  const comm = COMMODITY_PAIRS.find((p) => p.symbol === s);
  if (comm) return `${comm.base}/${comm.quote}`;

  // Revisar Quotes Crypto
  for (const q of ['USDT', 'USDC', 'BUSD', 'FDUSD']) {
    if (s.endsWith(q) && s.length > q.length) {
      return `${s.slice(0, -q.length)}/${q}`;
    }
  }

  return s;
}

