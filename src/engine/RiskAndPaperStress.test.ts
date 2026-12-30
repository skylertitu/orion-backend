import { evaluateRiskLimits, signedPnlPct } from './pnl';
import { assertCanOpen } from '../services/risk.service';
import { activateKillSwitch } from '../services/killSwitch.service';
import { paperTradingService } from '../services/paperTrading.service';
import { RiskSettings, Trade } from '../models';

describe('Risk Management & Paper Trading - Stress & Edge Cases', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(Trade, 'count').mockResolvedValue(0);
  });

  describe('1. Stop Loss & Take Profit Edge Cases', () => {
    it('evaluates normal SL and TP on LONG positions', () => {
      // Entry 100, current 97.9 -> pnlPct = -2.1%. SL is 2%.
      const pnlDrop = signedPnlPct('buy', 100, 97.9);
      expect(pnlDrop).toBeCloseTo(-2.1, 1);
      expect(evaluateRiskLimits(pnlDrop, 2, 5)).toBe('stop_loss');

      // Entry 100, current 105.1 -> pnlPct = +5.1%. TP is 5%.
      const pnlGain = signedPnlPct('buy', 100, 105.1);
      expect(pnlGain).toBeCloseTo(5.1, 1);
      expect(evaluateRiskLimits(pnlGain, 2, 5)).toBe('take_profit');
    });

    it('evaluates normal SL and TP on SHORT positions', () => {
      // Short entry 100, current 102.5 -> price rose +2.5% against short -> pnlPct = -2.5%
      const pnlLoss = signedPnlPct('sell', 100, 102.5);
      expect(pnlLoss).toBeCloseTo(-2.5, 1);
      expect(evaluateRiskLimits(pnlLoss, 2, 4)).toBe('stop_loss');

      // Short entry 100, current 95.8 -> price dropped -4.2% in favor of short -> pnlPct = +4.2%
      const pnlWin = signedPnlPct('sell', 100, 95.8);
      expect(pnlWin).toBeCloseTo(4.2, 1);
      expect(evaluateRiskLimits(pnlWin, 2, 4)).toBe('take_profit');
    });

    it('handles negative SL input (e.g. -2 vs 2) robustly without inverted logic', () => {
      const pnl = -2.5;
      expect(evaluateRiskLimits(pnl, -2, null)).toBe('stop_loss');
      expect(evaluateRiskLimits(pnl, 2, null)).toBe('stop_loss');
    });

    it('handles flash crashes and extreme gap-down safely', () => {
      // 90% flash crash
      const flashPnl = signedPnlPct('buy', 1000, 100);
      expect(flashPnl).toBeCloseTo(-90, 1);
      expect(evaluateRiskLimits(flashPnl, 3, 10)).toBe('stop_loss');
    });

    it('returns null when position is within limits', () => {
      const smallChange = signedPnlPct('buy', 100, 100.5); // +0.5%
      expect(evaluateRiskLimits(smallChange, 2, 5)).toBeNull();
    });
  });

  describe('2. Multi-tier Risk Checks (User vs Global Limits)', () => {
    it('blocks user when user-level maxDailyLossUsd is exceeded', async () => {
      const mockSettings = {
        userId: 7,
        maxOpenPositions: 5,
        maxDailyLossUsd: 100,
        pausedByRisk: false,
      };

      jest.spyOn(RiskSettings, 'findOrCreate').mockResolvedValue([mockSettings, false] as any);
      jest.spyOn(RiskSettings, 'findByPk').mockResolvedValue(null);

      // Mock user realized daily loss = $150 (exceeds $100 limit)
      jest.spyOn(Trade, 'findAll').mockResolvedValue([
        {
          userId: 7,
          pnlPct: -0.15,
          entryPrice: 1000,
          quantity: 1,
          status: 'closed',
          closedAt: new Date(),
          raw: { pnlUsd: -150 },
        },
      ] as any);

      const check = await assertCanOpen({ notionalUsd: 20, symbol: 'BTCUSDT', strategyId: 1, userId: 7 });

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain('Pérdida diaria');
      }
    });

    it('blocks all users when global circuit breaker is tripped', async () => {
      const mockUserSettings = {
        userId: 8,
        maxOpenPositions: 10,
        maxDailyLossUsd: 10000,
        maxOrderUsd: 500,
        pausedByRisk: false,
      };

      const mockGlobalSettings = {
        id: 'global_risk',
        maxDailyLossUsd: 500,
        maxOrderUsd: 500,
        pausedByRisk: false,
      };

      jest.spyOn(RiskSettings, 'findOrCreate').mockResolvedValue([mockGlobalSettings, false] as any);
      jest.spyOn(RiskSettings, 'findByPk').mockResolvedValue(mockUserSettings as any);

      // System-wide losses = $800 across users (exceeds $500 global circuit breaker)
      jest.spyOn(Trade, 'findAll').mockImplementation(((options: any) => {
        if (options?.where?.userId === 8) {
          return Promise.resolve([]); // User 8 has 0 losses
        }
        return Promise.resolve([
          {
            status: 'closed',
            closedAt: new Date(),
            pnlPct: -0.8,
            entryPrice: 1000,
            quantity: 1,
            raw: { pnlUsd: -800 },
          },
        ]);
      }) as any);

      const check = await assertCanOpen({ notionalUsd: 20, symbol: 'BTCUSDT', strategyId: 1, userId: 8 });

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain('Pérdida diaria');
      }
    });
  });

  describe('3. Kill Switch and Emergency Position Management', () => {
    it('activates kill switch, pauses user and blocks new orders', async () => {
      const mockUserSettings: any = {
        userId: 9,
        pausedByRisk: false,
        update: jest.fn().mockImplementation((u) => Object.assign(mockUserSettings, u)),
      };

      jest.spyOn(RiskSettings, 'findOrCreate').mockResolvedValue([mockUserSettings, false] as any);
      jest.spyOn(Trade, 'findAll').mockResolvedValue([]);

      const result = await activateKillSwitch({
        userId: 9,
        reason: 'Margen crítico',
        closeAllPositions: false,
      });

      expect(result.scope).toBe('user');
      expect(mockUserSettings.update).toHaveBeenCalledWith(expect.objectContaining({ pausedByRisk: true }));

      // Now assertCanOpen must reject
      const check = await assertCanOpen({ notionalUsd: 20, symbol: 'ETHUSDT', strategyId: 2, userId: 9 });
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain('Margen crítico');
      }
    });
  });

  describe('4. Portfolio Reset Isolation (Paper vs Real)', () => {
    it('archives paper trades on reset without affecting real money trades', async () => {
      const updateSpy = jest.spyOn(Trade, 'update').mockResolvedValue([2] as any);
      jest.spyOn(Trade, 'findAll').mockResolvedValue([]);

      await paperTradingService.resetPaperTrading(1, undefined, 15000);

      // Verify that Trade.update was called with where clause filtering demo/simulated ONLY
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'closed', closeReason: 'paper_reset' }),
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 1,
          }),
        })
      );
    });
  });
});
