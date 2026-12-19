const request = require('supertest');

const mockAllAsync = jest.fn();
jest.mock('../../utils/db-helpers', () => ({
  getAsync: jest.fn(),
  allAsync: (...args) => mockAllAsync(...args),
  runAsync: jest.fn(),
}));
jest.mock('../../services/ai-config', () => ({ getAIConfig: jest.fn(), updateAIConfig: jest.fn(), isAIAvailable: jest.fn() }));
jest.mock('../../services/ai-gateway', () => ({ listModels: jest.fn(), chat: jest.fn() }));
jest.mock('../../services/ai-orchestrator', () => ({ handleChat: jest.fn() }));

const router = require('../ai-chat');
const { buildApp } = require('./_helpers');
const app = buildApp(a => a.use('/api/ai', router));

describe('AI conversation history search', () => {
  beforeEach(() => mockAllAsync.mockReset());

  test('matches messages across more than the default 50 conversations without loading full message bodies', async () => {
    const rows = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      title: `Conversation ${index + 1}`,
      message_count: 7,
      summary: `Opening prompt ${index + 1}`,
    }));
    mockAllAsync.mockResolvedValue(rows);

    const res = await request(app).get('/api/ai/conversations?search=buried%20needle');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(120);
    expect(res.body[0].summary).toBe('Opening prompt 1');
    const [sql, params] = mockAllAsync.mock.calls[0];
    expect(sql).toContain('matched.content LIKE');
    expect(sql).toContain('summary.role = \'user\'');
    expect(sql).not.toContain('SELECT id, role, content, model');
    expect(params).toEqual(['%buried needle%', '%buried needle%', 200]);
  });

  test('escapes LIKE metacharacters and keeps the unfiltered history bounded to 50', async () => {
    mockAllAsync.mockResolvedValue([]);
    await request(app).get('/api/ai/conversations?search=%25_\\');
    expect(mockAllAsync.mock.calls[0][1]).toEqual(['%\\%\\_\\\\%', '%\\%\\_\\\\%', 200]);

    mockAllAsync.mockClear();
    await request(app).get('/api/ai/conversations');
    expect(mockAllAsync.mock.calls[0][0]).not.toContain('matched.content LIKE');
    expect(mockAllAsync.mock.calls[0][1]).toEqual([50]);
  });
});
