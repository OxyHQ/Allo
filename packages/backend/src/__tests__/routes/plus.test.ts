import express from 'express';
import request from 'supertest';
import { describe, expect, it, mock } from 'bun:test';
import { OxyApiError } from '@oxy.so/core';
import type { ActingFor } from '@oxy.so/core/server';
import { createPlusRoutes } from '../../routes/plus';
import { type AlloPlusReader, hasAlloPlus } from '../../services/plus/alloPlusAccess';

/**
 * Allo Plus, read from Oxy's ledger the way Mention reads Mention Plus: the
 * `allo` product's `plus` capability with a live grant, for the session's own
 * account, and never a grant on a failure.
 */

const ME = '507f1f77bcf86cd799439011';
const OPERATOR = '507f1f77bcf86cd799439022';

function snapshot(keys: Array<[string, string[]]>, account = ME, productId = 'allo') {
  return {
    schemaVersion: 1,
    access: {
      schemaVersion: 1,
      subjectAccountId: account,
      productId,
      evaluatedAt: '2026-12-12T00:00:00.000Z',
      capabilities: keys.map(([key, grantIds]) => ({ key, grantIds })),
      quotas: [],
      conflicts: [],
    },
    grants: keys.flatMap(([key, grantIds]) =>
      grantIds.map((id) => ({
        schemaVersion: 1,
        id,
        sourceSegmentId: `segment-${id}`,
        beneficiaryAccountId: account,
        offerId: 'allo_plus_monthly',
        offerVersion: 1,
        origin: 'individual',
        benefit: { kind: 'capability', productId, key },
        period: { start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' },
        revokedAt: null,
      })),
    ),
  };
}

/** A reader whose acting-for client answers `answer` (or throws it), recording what it was asked. */
function reader(answer: unknown) {
  const calls: Array<{ subject: ActingFor; method: string; path: string }> = [];
  const double: AlloPlusReader = {
    actingFor: ((subject: ActingFor) => ({
      request: mock(async (method: string, path: string) => {
        calls.push({ subject, method, path });
        if (answer instanceof Error) throw answer;
        return answer;
      }),
    })) as unknown as AlloPlusReader['actingFor'],
  };
  return { double, calls };
}

describe('hasAlloPlus', () => {
  it('asks Oxy for the allo product of the account, acting for it', async () => {
    const { double, calls } = reader(snapshot([['plus', ['g1']]]));
    expect(await hasAlloPlus({ accountId: ME }, double)).toBe(true);
    expect(calls).toEqual([
      {
        subject: { accountId: ME },
        method: 'GET',
        path: `/v1/products/allo/access/${ME}/service-grants`,
      },
    ]);
  });

  it('is Plus only with a live grant of the plus capability', async () => {
    expect(await hasAlloPlus({ accountId: ME }, reader(snapshot([])).double)).toBe(false);
    expect(await hasAlloPlus({ accountId: ME }, reader(snapshot([['plus', []]])).double)).toBe(
      false,
    );
    expect(await hasAlloPlus({ accountId: ME }, reader(snapshot([['other', ['g']]])).double)).toBe(
      false,
    );
  });

  it('refuses an answer about another account or product', async () => {
    await expect(
      hasAlloPlus({ accountId: ME }, reader(snapshot([['plus', ['g']]], OPERATOR)).double),
    ).rejects.toThrow('attribution');
    await expect(
      hasAlloPlus({ accountId: ME }, reader(snapshot([['plus', ['g']]], ME, 'mention')).double),
    ).rejects.toThrow('attribution');
  });

  it("reads Oxy's refusal as no Plus and an outage as an error, never as Plus", async () => {
    const refused = new OxyApiError('Forbidden', { status: 403, code: 'FORBIDDEN' });
    expect(await hasAlloPlus({ accountId: ME }, reader(refused).double)).toBe(false);
    const concealed = new OxyApiError('Product access is unavailable', {
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(await hasAlloPlus({ accountId: ME }, reader(concealed).double)).toBe(false);
    const outage = new OxyApiError('Product access is not configured', {
      status: 503,
      code: 'PRODUCT_ACCESS_NOT_CONFIGURED',
    });
    await expect(hasAlloPlus({ accountId: ME }, reader(outage).double)).rejects.toBe(outage);
  });
});

describe('GET /api/plus', () => {
  function app(answer: unknown, actor?: { actorAccountId: string; effectiveAccountId: string }) {
    const { double, calls } = reader(answer);
    const server = express();
    server.use((req, _res, next) => {
      Reflect.set(req, 'userId', ME);
      Reflect.set(req, 'user', { id: ME });
      if (actor) Reflect.set(req, 'oxyActor', actor);
      next();
    });
    server.use('/api/plus', createPlusRoutes({ reader: double }));
    return { server, calls };
  }

  it("answers the session's own account and whether it has Allo Plus", async () => {
    const { server } = app(snapshot([['plus', ['g1']]]));
    const res = await request(server).get('/api/plus');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { accountId: ME, hasPlus: true } });
  });

  it('acts for the account with the person operating it', async () => {
    const { server, calls } = app(snapshot([]), {
      actorAccountId: OPERATOR,
      effectiveAccountId: ME,
    });
    const res = await request(server).get('/api/plus');
    expect(res.body).toEqual({ data: { accountId: ME, hasPlus: false } });
    expect(calls[0]?.subject).toEqual({ accountId: ME, requesterAccountId: OPERATOR });
  });

  it('answers 503 when Oxy cannot say, never a guess', async () => {
    const { server } = app(new Error('ledger down'));
    const res = await request(server).get('/api/plus');
    expect(res.status).toBe(503);
    expect(res.body.data).toBeUndefined();
  });
});
