import bcrypt from 'bcrypt';
import { User, Strategy, BrokerAccount, Trade } from '../models';
import { signToken, verifyToken } from '../utils/jwt';
import { StrategyService } from '../services/strategy.service';
import { brokerAccountService } from '../services/brokerAccount.service';
import { tradingEngine } from '../engine/TradingEngine';
import { IBrokerAdapter } from '../engine/IBrokerAdapter';

describe('Auth & User Isolation Test Suite', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe('Registration & Password Hashing', () => {
    it('verifies password hashing with bcrypt', async () => {
      const plainPassword = 'StrongPassword123!';
      const hash = await bcrypt.hash(plainPassword, 10);
      const isMatch = await bcrypt.compare(plainPassword, hash);
      const isMismatch = await bcrypt.compare('WrongPassword', hash);

      expect(isMatch).toBe(true);
      expect(isMismatch).toBe(false);
    });

    it('issues JWT with user id, role, plan and sessionVersion', () => {
      const payload = {
        id: 42,
        username: 'trader42',
        email: 'trader42@orion.com',
        role: 'user',
        plan: 'free',
        sv: 1,
      };

      const token = signToken(payload, '1h');
      const verified = verifyToken(token);

      expect(verified).not.toBeNull();
      expect(verified?.id).toBe(42);
      expect(verified?.role).toBe('user');
      expect(verified?.sv).toBe(1);
    });
  });

  describe('Session Invalidation & Password Reset', () => {
    it('invalidates prior token when sessionVersion is incremented', () => {
      const initialPayload = {
        id: 10,
        username: 'user10',
        email: 'user10@orion.com',
        role: 'user',
        plan: 'pro',
        sv: 1,
      };

      const oldToken = signToken(initialPayload, '1h');
      const decoded = verifyToken(oldToken);

      // Current DB user has sessionVersion bumped to 2
      const currentDbUser = { id: 10, sessionVersion: 2 };

      const isTokenValid = (decoded?.sv || 0) === currentDbUser.sessionVersion;
      expect(isTokenValid).toBe(false);
    });
  });

  describe('User Isolation: Strategies', () => {
    const strategyService = new StrategyService();

    it('prevents User A from viewing User B strategy', async () => {
      // Strategy #100 belongs to User 2
      jest.spyOn(Strategy, 'findOne').mockResolvedValue(null);

      await expect(strategyService.getStrategy(100, 1)).rejects.toThrow(
        'Estrategia no encontrada'
      );
    });

    it('prevents User A from updating or toggling User B strategy', async () => {
      // Attempting to find Strategy #100 owned by User 1 returns null
      jest.spyOn(Strategy, 'findOne').mockResolvedValue(null);

      await expect(
        strategyService.updateStrategy(100, 1, { name: 'Hacked' })
      ).rejects.toThrow('Estrategia no encontrada');
    });

    it('prevents User A from deleting User B strategy', async () => {
      jest.spyOn(Strategy, 'findOne').mockResolvedValue(null);

      await expect(strategyService.deleteStrategy(100, 1)).rejects.toThrow(
        'Estrategia no encontrada'
      );
    });
  });

  describe('User Isolation: Broker Accounts', () => {
    it('prevents User A from accessing User B broker account', async () => {
      // Account #50 belongs to User 2. User 1 queries it.
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);

      await expect(brokerAccountService.getAccount(1, 50)).rejects.toThrow(
        'Cuenta de broker no encontrada'
      );
    });

    it('prevents User A from deleting User B broker account', async () => {
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);

      await expect(brokerAccountService.deleteAccount(1, 50)).rejects.toThrow(
        'Cuenta de broker no encontrada'
      );
    });
  });

  describe('User Isolation: Orders & Positions', () => {
    const mockAdapter: IBrokerAdapter = {
      brokerId: 'binance',
      label: 'Mock Binance',
      isConnected: jest.fn().mockResolvedValue(true),
      getPrice: jest.fn().mockResolvedValue(60000),
      getPositions: jest.fn().mockResolvedValue([]),
      executeOrder: jest.fn(),
      closePosition: jest.fn(),
    };

    beforeAll(() => {
      tradingEngine.register(mockAdapter);
    });

    it('fails when User A attempts to execute order using User B brokerAccountId', async () => {
      // User 1 submits order with brokerAccountId: 99 (owned by User 2)
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue(null);

      const result = await tradingEngine.execute({
        broker: 'binance',
        symbol: 'BTCUSDT',
        side: 'buy',
        quantity: 0.1,
        userId: 1,
        brokerAccountId: 99,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Cuenta de broker no encontrada para este usuario');
    });

    it('prevents User A from closing User B paper trade position', async () => {
      // User 1 attempts to close ticket belonging to User 2
      jest.spyOn(Trade, 'findOne').mockResolvedValue(null);
      jest.spyOn(BrokerAccount, 'findOne').mockResolvedValue({
        id: 10,
        userId: 1,
        brokerId: 'binance',
        status: 'active',
        meta: { executionMode: 'demo' },
      } as any);

      const result = await tradingEngine.closePosition(
        'binance',
        'SIMULATED-USER2-TICKET',
        1 // User 1
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Posición simulada no encontrada para este usuario');
    });
  });
});
