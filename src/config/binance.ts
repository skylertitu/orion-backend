export const BINANCE_API_BASE = 'https://api.binance.com/api/v3';

export type BinanceNetwork = 'bitcoin' | 'ethereum' | 'solana' | 'bnb' | 'other';

export interface BinancePair {
  symbol: string;
  base: string;
  name: string;
  network: BinanceNetwork;
}

export const BINANCE_PAIRS: BinancePair[] = [
  { symbol: 'BTCUSDT', base: 'BTC', name: 'Bitcoin', network: 'bitcoin' },
  { symbol: 'ETHUSDT', base: 'ETH', name: 'Ethereum', network: 'ethereum' },
  { symbol: 'BNBUSDT', base: 'BNB', name: 'BNB', network: 'bnb' },
  { symbol: 'XRPUSDT', base: 'XRP', name: 'XRP', network: 'other' },
  { symbol: 'SOLUSDT', base: 'SOL', name: 'Solana', network: 'solana' },
  { symbol: 'JUPUSDT', base: 'JUP', name: 'Jupiter', network: 'solana' },
  { symbol: 'RAYUSDT', base: 'RAY', name: 'Raydium', network: 'solana' },
  { symbol: 'WIFUSDT', base: 'WIF', name: 'dogwifhat', network: 'solana' },
  { symbol: 'BONKUSDT', base: 'BONK', name: 'Bonk', network: 'solana' },
  { symbol: 'RENDERUSDT', base: 'RENDER', name: 'Render', network: 'solana' },
  { symbol: 'PEPEUSDT', base: 'PEPE', name: 'Pepe', network: 'ethereum' },
  { symbol: 'SHIBUSDT', base: 'SHIB', name: 'Shiba Inu', network: 'ethereum' },
  { symbol: 'AAVEUSDT', base: 'AAVE', name: 'Aave', network: 'ethereum' },
  { symbol: 'ARBUSDT', base: 'ARB', name: 'Arbitrum', network: 'ethereum' },
  { symbol: 'OPUSDT', base: 'OP', name: 'Optimism', network: 'ethereum' },
  { symbol: 'DOGEUSDT', base: 'DOGE', name: 'Dogecoin', network: 'other' },
  { symbol: 'ADAUSDT', base: 'ADA', name: 'Cardano', network: 'other' },
  { symbol: 'AVAXUSDT', base: 'AVAX', name: 'Avalanche', network: 'other' },
  { symbol: 'LINKUSDT', base: 'LINK', name: 'Chainlink', network: 'other' },
  { symbol: 'LTCUSDT', base: 'LTC', name: 'Litecoin', network: 'other' },
  { symbol: 'DOTUSDT', base: 'DOT', name: 'Polkadot', network: 'other' },
  { symbol: 'TRXUSDT', base: 'TRX', name: 'TRON', network: 'other' },
  { symbol: 'SUIUSDT', base: 'SUI', name: 'Sui', network: 'other' },
  { symbol: 'NEARUSDT', base: 'NEAR', name: 'NEAR Protocol', network: 'other' },
  { symbol: 'APTUSDT', base: 'APT', name: 'Aptos', network: 'other' },
  { symbol: 'INJUSDT', base: 'INJ', name: 'Injective', network: 'other' },
  { symbol: 'ATOMUSDT', base: 'ATOM', name: 'Cosmos', network: 'other' },
];

export const BINANCE_SYMBOLS = BINANCE_PAIRS.map((p) => p.symbol);

const CRYPTO_QUOTES = ['USDT', 'USDC', 'FDUSD', 'BUSD', 'BTC', 'ETH', 'EUR', 'TRY'];

export function normalizeSymbol(input: string): string {
  if (!input) return 'BTCUSDT';
  const clean = input.toUpperCase().trim().replace(/[\/\-_:]/g, '');
  if (BINANCE_SYMBOLS.includes(clean)) return clean;
  // Si ya tiene una cotización crypto válida, respetarla
  for (const q of CRYPTO_QUOTES) {
    if (clean.endsWith(q) && clean.length > q.length) {
      return clean;
    }
  }
  return `${clean}USDT`;
}

export function isValidBinanceSymbol(symbol: string): boolean {
  const normalized = normalizeSymbol(symbol);
  return BINANCE_SYMBOLS.includes(normalized) ||
    CRYPTO_QUOTES.some((q) => normalized.endsWith(q) && normalized.length >= q.length + 2);
}
