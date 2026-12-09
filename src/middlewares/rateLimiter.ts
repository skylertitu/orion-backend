import rateLimit from 'express-rate-limit';

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: { success: false, error: 'Demasiados intentos. Espera unos minutos.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const walletLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { success: false, error: 'Demasiadas operaciones de billetera. Espera unos minutos.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const tradingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  message: { success: false, error: 'Demasiadas órdenes. Espera un momento.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { success: false, error: 'Demasiadas peticiones de administración.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  message: { success: false, error: 'Demasiadas alertas de webhook. Intenta en un minuto.' },
  standardHeaders: true,
  legacyHeaders: false,
});

export const globalApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  message: { success: false, error: 'Límite de peticiones excedido. Intenta en un momento.' },
  standardHeaders: true,
  legacyHeaders: false,
});
