import Stripe from 'stripe';
import { isUserPlan, type UserPlan } from '../config/plans';
import { PlanRequest, Strategy, User } from '../models';
import { logger } from '../utils/logger';
import { getWorkerInstance } from '../engine/workerRegistry';

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

export function stripePriceIdForPlan(plan: UserPlan): string | null {
  const map: Record<UserPlan, string | undefined> = {
    free: undefined,
    builder: process.env.STRIPE_PRICE_BUILDER,
    signals: process.env.STRIPE_PRICE_SIGNALS,
    analyst: process.env.STRIPE_PRICE_ANALYST,
  };
  const id = map[plan]?.trim();
  return id || null;
}

let stripeClient: Stripe | null = null;

export function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  if (!stripeClient) {
    stripeClient = new Stripe(key, { apiVersion: '2025-02-24.acacia' });
  }
  return stripeClient;
}

export function assertBillablePlan(plan: string): UserPlan {
  if (!isUserPlan(plan) || plan === 'free') {
    throw new Error('Elige un plan de pago (Indicadores, Señales o Analista)');
  }
  return plan;
}

/** Activa el plan del usuario tras checkout.session.completed / paid. */
export async function applyCheckoutSessionPaid(session: Stripe.Checkout.Session): Promise<{
  userId: number;
  plan: UserPlan;
} | null> {
  const meta = session.metadata || {};
  const userId = Number(meta.userId || session.client_reference_id || 0);
  const planRaw = String(meta.plan || '');
  if (!userId || !isUserPlan(planRaw) || planRaw === 'free') {
    logger.warn(`[billing] webhook sin metadata válida session=${session.id}`);
    return null;
  }
  const plan = planRaw as UserPlan;
  const user = await User.findByPk(userId);
  if (!user) {
    logger.warn(`[billing] webhook user ${userId} no encontrado`);
    return null;
  }

  await user.update({ plan });

  const requestId = Number(meta.planRequestId || 0);
  if (requestId) {
    await PlanRequest.update(
      { status: 'fulfilled', stripeSessionId: session.id },
      { where: { id: requestId, userId } }
    );
  } else {
    await PlanRequest.update(
      { status: 'fulfilled', stripeSessionId: session.id },
      { where: { userId, requestedPlan: plan, status: 'pending' } }
    );
  }

  logger.info(`[billing] plan activado user=${userId} plan=${plan} session=${session.id}`);
  return { userId, plan };
}

/**
 * Detiene y desactiva todos los bots/estrategias automáticas activas de un usuario
 * cuando su suscripción se cancela, expira o deja de estar pagada.
 */
export async function stopUserBotsForPlanTermination(
  userId: number,
  reason: string
): Promise<number> {
  const activeStrategies = await Strategy.findAll({
    where: { userId, isActive: true },
  });

  if (activeStrategies.length === 0) return 0;

  const worker = getWorkerInstance();
  let stopped = 0;

  for (const strat of activeStrategies) {
    try {
      if (worker?.pauseStrategy) {
        await worker.pauseStrategy(strat.id);
      } else {
        await strat.update({ isActive: false });
      }
      stopped++;
    } catch (err: any) {
      logger.warn(
        `[billing] Error pausando estrategia #${strat.id} de user=${userId}: ${err?.message || err}`
      );
      await strat.update({ isActive: false }).catch(() => {});
      stopped++;
    }
  }

  logger.warn(
    `[billing] Detenidos ${stopped} bots activos de user=${userId} por ${reason}`
  );
  return stopped;
}

/**
 * Maneja cancelación, expiración o impago de suscripción de Stripe:
 * baja el plan a 'free' y detiene automáticamente los bots 24/7 del usuario.
 */
export async function handleSubscriptionEnded(params: {
  userId?: number;
  customerEmail?: string | null;
  stripeCustomerId?: string | null;
  reason: string;
}): Promise<{ userId: number; stoppedBots: number } | null> {
  let user: User | null = null;

  if (params.userId && Number.isFinite(params.userId)) {
    user = await User.findByPk(params.userId);
  }

  if (!user && params.customerEmail) {
    user = await User.findOne({ where: { email: params.customerEmail.toLowerCase().trim() } });
  }

  if (!user && params.stripeCustomerId) {
    const stripe = getStripe();
    if (stripe) {
      try {
        const customer = await stripe.customers.retrieve(params.stripeCustomerId);
        if (!('deleted' in customer) && customer.email) {
          user = await User.findOne({ where: { email: customer.email.toLowerCase().trim() } });
        }
      } catch (err: any) {
        logger.warn(`[billing] No se pudo resolver customer ${params.stripeCustomerId}: ${err?.message}`);
      }
    }
  }

  if (!user) {
    logger.warn(`[billing] Cancelación recibida (${params.reason}) pero no se identificó usuario.`);
    return null;
  }

  // No degradar staff (admin / superadmin)
  if (user.role === 'admin' || user.role === 'superadmin') {
    logger.info(`[billing] Usuario staff #${user.id} exento de degradación automática (${params.reason}).`);
    return { userId: user.id, stoppedBots: 0 };
  }

  await user.update({ plan: 'free' });
  const stoppedBots = await stopUserBotsForPlanTermination(user.id, params.reason);

  logger.warn(
    `[billing] Suscripción terminada (${params.reason}): user=${user.id} degradado a 'free', bots detenidos=${stoppedBots}`
  );
  return { userId: user.id, stoppedBots };
}
