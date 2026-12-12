/**
 * `GET /api/chat-privacy/*` over stand-in reads: whether the caller may start a chat with someone (and why not), and how
 * many message requests wait for them, counting chats waiting for their first device from people they do not follow.
 */
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'bun:test';
import { chatAcceptanceResponseSchema, chatRequestsCountResponseSchema } from '@allo/shared-types';
import { createChatPrivacyRoutes, type ChatPrivacyDeps } from '../../routes/chatPrivacy';
import type { ChatAcceptanceReads } from '../../services/platform/chatAcceptance';

const ME = '6a2f851751b784a86fd0e9a1';
const THEM = '6a2f851751b784a86fd0e9a2';

function app(deps: ChatPrivacyDeps): express.Express {
  const built = express();
  built.use((req, _res, next) => {
    Reflect.set(req, 'userId', ME);
    Reflect.set(req, 'user', { id: ME });
    Reflect.set(req, 'accessToken', 'token-me');
    next();
  });
  built.use('/api/chat-privacy', createChatPrivacyRoutes(deps));
  return built;
}

function reads(setting: string, follows: boolean): ChatAcceptanceReads {
  return {
    alloBlocked: async () => false,
    oxyBlocked: async () => false,
    whoCanMessage: async () => setting,
    followsSender: async () => follows,
  };
}

describe('GET /api/chat-privacy/accepts/:accountId', () => {
  it('says where a chat would land, or why it cannot be started', async () => {
    const open = await request(app({ acceptance: reads('everyone', false) })).get(
      `/api/chat-privacy/accepts/${THEM}`,
    );
    expect(open.status).toBe(200);
    expect(chatAcceptanceResponseSchema.parse(open.body.data)).toEqual({
      accepts: true,
      inbox: 'request',
    });

    const closed = await request(app({ acceptance: reads('following', false) })).get(
      `/api/chat-privacy/accepts/${THEM}`,
    );
    expect(chatAcceptanceResponseSchema.parse(closed.body.data)).toEqual({
      accepts: false,
      reason: 'following',
    });
  });

  it('refuses an id that is no Oxy account id', async () => {
    const answer = await request(app({ acceptance: reads('everyone', true) })).get(
      '/api/chat-privacy/accepts/not%20an%20id',
    );
    expect(answer.status).toBe(400);
  });
});

describe('GET /api/chat-privacy/requests', () => {
  it('counts the Requests and the waiting chats from people the caller does not follow', async () => {
    const answer = await request(
      app({
        requestCount: async () => 2,
        waiting: async () => ['followed', 'stranger-1', 'stranger-2'],
        following: async (_token, ids) =>
          Object.fromEntries(ids.map((id) => [id, id === 'followed'])),
      }),
    ).get('/api/chat-privacy/requests');
    expect(answer.status).toBe(200);
    expect(chatRequestsCountResponseSchema.parse(answer.body.data)).toEqual({ count: 4 });
  });

  it('asks Oxy nothing when no chat waits', async () => {
    let asked = false;
    const answer = await request(
      app({
        requestCount: async () => 0,
        waiting: async () => [],
        following: async () => {
          asked = true;
          return {};
        },
      }),
    ).get('/api/chat-privacy/requests');
    expect(answer.body.data).toEqual({ count: 0 });
    expect(asked).toBe(false);
  });
});
